/**
 * WhatsApp business registration — plan choice → image-first → review.
 *
 * Entry order (deliberate):
 *   1. Choose how to activate: 90-day free trial or USD 2/month paid.
 *   2. Offer to upload a business card / flyer / banner / advert (image-first).
 *      The user may explicitly skip and enter details manually.
 *   3. Only after (2) do we ask the registration questions.
 *
 * The old registration handler can never start before the image-first step
 * has been completed or skipped: every state transition below goes through
 * REGISTRATION_STARTED → REGISTRATION_AWAITING_IMAGE → collecting/review.
 *
 * The native WhatsApp Flow is intentionally NOT launched from this entry
 * point. A published Flow ID can be an older form (the "Question 1 of 11"
 * experience), which would bypass the upload step entirely. The Flow data
 * exchange endpoint remains available, but chat registration is the
 * deterministic path.
 */

import { sendWhatsAppMessage, sendInteractiveButtons } from './whatsapp.js'
import {
  setConversationState,
  getConversationState,
  updateConversationContext,
  clearConversationState,
} from './bot-state.js'
import { analyseBusinessMaterial, RegistrationFields } from './ai-registration.js'
import { categories, matchCategory } from '../data/categories.js'
import { extractRegistrationEntities, hasGeminiKey } from './gemini.js'
import { createListing, autoRequestUnapprovedFeatures, adminRequestNotice } from './listing-create.js'
import { sendAdminNotice, pendingVerificationButtons, reviewRequestButtons, submissionNoticeBody } from './admin-notice.js'
import { getApprovedCategories } from './approved-data.js'
import { categoryDecision } from './category-match.js'
import { toFullPhone, classifyPhone } from './phone.js'
import { findCityLearned } from './learned.js'
import { SITE_URL } from './site-url.js'
import { requestTrial } from './trial-helpers.js'
import { PLAN_CONFIG, TRIAL_PLAN_LABEL, formatUsd, type PlanType, type TrialStatus } from '../types/index.js'
import { getSupabase } from './supabase-server.js'
import { logOnboarding, maskPhone } from './onboarding-log.js'

const CATEGORY_NAMES = categories.map(c => c.name)

/** The five details createListing cannot do without. */
const REQUIRED_FIELDS = ['business_name', 'category', 'phone', 'city', 'description'] as const
type RequiredField = (typeof REQUIRED_FIELDS)[number]

const FIELD_LABELS: Record<RequiredField, string> = {
  business_name: 'Business name',
  category: 'Category',
  phone: 'WhatsApp / phone number',
  city: 'City or town',
  description: 'What your business offers',
}

export const REGISTRATION_BUTTONS = {
  upload: 'reg_upload',
  skip: 'reg_skip',
  proceed: 'reg_proceed',
  edit: 'reg_edit',
  planTrial: 'reg_plan_trial',
  planPaid: 'reg_plan_paid',
  publish: 'reg_publish',
  cancel: 'reg_cancel',
  talkAdmin: 'reg_talk_admin',
  askAdminPermission: 'reg_ask_admin_permission',
  changePhone: 'reg_change_phone',
} as const

function imageFirstMessage(planLabel: string) {
  return (
    `🏪 *Let's get your business listed!*\n\n` +
    `You chose: *${planLabel}*\n\n` +
    `Have a business card, flyer, banner or advert? Send us a picture and our AI ` +
    `will extract the business information it can identify, saving you time.\n\n` +
    `You can also skip this step and enter your details manually.`
  )
}

async function sendPlanChoice(phone: string) {
  await setConversationState(phone, 'REGISTRATION_STARTED', { step: 'choose_plan' })
  logOnboarding('registration_plan_menu', { phone: maskPhone(phone) })

  const paid = PLAN_CONFIG['1m']
  await sendInteractiveButtons(
    phone,
    `🏪 *Business listing — choose how to activate*\n\n` +
      `🆓 *${TRIAL_PLAN_LABEL}* — no payment required. Starts only after an administrator approves your listing. One trial per business.\n\n` +
      `💳 *${paid.label}* — USD ${formatUsd(paid.price)} per month via EcoCash.\n\n` +
      `Which option would you like?`,
    [
      { id: REGISTRATION_BUTTONS.planTrial, title: '90-Day Free Trial' },
      { id: REGISTRATION_BUTTONS.planPaid, title: `USD ${formatUsd(paid.price)}/month` },
    ]
  )
}

async function sendImageFirst(phone: string, plan: 'trial' | PlanType) {
  const planLabel = plan === 'trial' ? TRIAL_PLAN_LABEL : PLAN_CONFIG[plan].label
  await setConversationState(phone, 'REGISTRATION_AWAITING_IMAGE', {
    step: 'choose_material',
    approvedPlan: plan,
    trialRequested: plan === 'trial',
  })
  logOnboarding('registration_image_first', {
    phone: maskPhone(phone),
    plan,
  })

  await sendInteractiveButtons(phone, imageFirstMessage(planLabel), [
    { id: REGISTRATION_BUTTONS.upload, title: '📷 Send a picture' },
    { id: REGISTRATION_BUTTONS.skip, title: 'Skip and enter manually' },
  ])
}

/** Pick the trial or paid plan, then immediately offer the upload step. */
export async function chooseRegistrationPlan(phone: string, choice: string): Promise<boolean> {
  const lower = (choice || '').toLowerCase().trim()
  let plan: 'trial' | PlanType | null = null

  if (
    lower === REGISTRATION_BUTTONS.planTrial ||
    lower === 'trial' ||
    lower === 'free' ||
    lower === '1' ||
    lower.includes('trial')
  ) {
    plan = 'trial'
  } else if (
    lower === REGISTRATION_BUTTONS.planPaid ||
    lower === 'paid' ||
    lower === '2' ||
    lower === '1m' ||
    lower.includes('2')
  ) {
    plan = '1m'
  }

  if (!plan) return false

  logOnboarding('registration_plan_selected', { phone: maskPhone(phone), plan })
  await sendImageFirst(phone, plan)
  return true
}

/**
 * Entry point. Resumes an in-progress registration instead of creating a
 * second session; otherwise starts with the plan choice.
 */
export async function startRegistrationFlow(phone: string, opts: { force?: boolean } = {}) {
  if (!opts.force) {
    const existing = await getConversationState(phone)
    const state = existing?.state || ''
    const context = existing?.context || {}

    if (state.startsWith('REGISTRATION_') && state !== 'REGISTRATION_PROCESSING_IMAGE') {
      logOnboarding('registration_resumed', { phone: maskPhone(phone), state, step: context.step })
      if (state === 'REGISTRATION_AWAITING_IMAGE') {
        if (context.approvedPlan) {
          await sendImageFirst(phone, context.approvedPlan)
        } else {
          await sendPlanChoice(phone)
        }
      } else if (state === 'REGISTRATION_FINAL_REVIEW' && context.listing) {
        await showFinalReview(phone, context)
      } else if (state === 'REGISTRATION_COLLECTING_FIELDS') {
        await sendWhatsAppMessage(
          phone,
          `📝 Continuing your registration.\n\n${getPromptForField(
            (context.missing || [])[context.currentMissingIndex || 0] || 'business_name'
          )}\n\n(Type *cancel* at any time to abort)`
        )
      } else if (state === 'REGISTRATION_COLLECTING_OPTIONAL') {
        await askNextOptional(phone, context.optionalQueue || [], context.optionalIndex || 0)
      } else {
        await sendPlanChoice(phone)
      }
      return
    }
  }

  await sendPlanChoice(phone)
}

function startManualCollection(phone: string, context: any, opts: { collected?: RegistrationFields } = {}) {
  const fields = opts.collected || (context.fields as RegistrationFields) || ({} as RegistrationFields)
  const missing = REQUIRED_FIELDS.filter(key => !fields?.[key]?.value)
  const index = 0

  return setConversationState(phone, 'REGISTRATION_COLLECTING_FIELDS', {
    ...context,
    step: 'collecting_fields',
    manual: true,
    fields,
    missing,
    currentMissingIndex: index,
  })
}

const OPTIONAL_FIELDS: { key: 'website' | 'address' | 'calls' | 'password'; label: string; prompt: string }[] = [
  {
    key: 'website',
    label: 'Website',
    prompt: `Share your website link (e.g. https://example.co.zw), or tap Skip — if you don't have one, we'll create a free site page for you.`,
  },
  {
    key: 'address',
    label: 'Physical address',
    prompt: `What's your physical address (so customers can find you)? Tap Skip if you don't have a storefront.`,
  },
  {
    key: 'calls',
    label: 'Calls number',
    prompt: `Is there a number customers can call? Reply with it, or tap Skip if WhatsApp is the only way to reach you.`,
  },
  {
    key: 'password',
    label: 'Portal password',
    prompt: `Create a password for your business portal (at least 8 characters, with letters and numbers) so you can log in and edit your listing anytime. Skip is fine — you can set it later online at the link we send (loads a web page, so it uses mobile data).`,
  },
]

function validatePassword(value: string): { ok: boolean; reason?: string } {
  if (value.length < 8) return { ok: false, reason: 'That password is too short — it needs at least 8 characters.' }
  if (!/[A-Za-z]/.test(value)) return { ok: false, reason: 'Your password needs at least one letter.' }
  if (!/[0-9]/.test(value)) return { ok: false, reason: 'Your password needs at least one number.' }
  return { ok: true }
}

function looksLikeWebsite(value: string): boolean {
  const v = value.trim()
  if (/^https?:\/\//i.test(v)) return true
  return /^[^\s]+\.[^\s]+$/.test(v)
}

/** Resolve a free-text city answer to a known Zimbabwe city (or the special
 *  "remote"/nationwide marker). Returns null when the text cannot be matched
 *  to a city, so the caller can re-prompt instead of storing a sentence. */
async function resolveCityInput(value: string): Promise<string | null> {
  const trimmed = value.trim()
  const lower = trimmed.toLowerCase()
  if (!trimmed) return null
  if (lower === 'remote' || lower === '*' || lower === 'nationwide' || lower === 'whole country' || lower === 'online' || lower === 'countrywide') {
    return 'remote'
  }
  return findCityLearned(trimmed)
}

/** One typed correction, e.g. `Name: Green World` or `edit City: Bulawayo`. */
type ListingEdit = { fieldKey: string; label: string; value: string }

/**
 * Map what the owner typed before the colon onto a listing field. Owners type
 * the label in their own words, so the match is by keyword rather than an
 * exact string: "Calls", "call number" and "telephone" all mean the same
 * field. Returns null for anything that is not a correction, which lets the
 * caller treat the message as an answer to a pending question instead.
 */
function parseListingEdit(text: string): ListingEdit | null {
  const m = text.match(/^(?:edit\s+)?([A-Za-z][A-Za-z ]{2,20}?)\s*:\s*([\s\S]+)$/i)
  if (!m) return null
  const label = m[1].trim().toLowerCase()
  const value = m[2].trim()
  if (!value || value.length > 400) return null
  // "Call" must be checked before "number" so "Calls number" is not a phone.
  if (label.includes('call') || label.includes('telephone')) return { fieldKey: 'calls', label: 'Calls number', value }
  if (label.includes('name')) return { fieldKey: 'business_name', label: 'Business name', value }
  if (label.includes('categor')) return { fieldKey: 'category', label: 'Category', value }
  if (label.includes('city') || label.includes('town')) return { fieldKey: 'city', label: 'City', value }
  if (label.includes('phone') || label.includes('whatsapp') || label.includes('number')) return { fieldKey: 'phone', label: 'WhatsApp number', value }
  if (label.includes('description') || label.includes('offer') || label.includes('bio')) return { fieldKey: 'description', label: 'Description', value }
  if (label.includes('website') || label.includes('site')) return { fieldKey: 'website', label: 'Website', value }
  if (label.includes('address')) return { fieldKey: 'address', label: 'Physical address', value }
  if (label.includes('area') || label.includes('suburb')) return { fieldKey: 'area', label: 'Area', value }
  if (label.includes('price')) return { fieldKey: 'price_range', label: 'Price range', value }
  return null
}

/** The draft listing is always derived from the field set, never the other way
 * round — otherwise an edit saved on the listing is silently reverted the next
 * time the review screen rebuilds it from the fields. */
function buildListingFromFields(fields: any): any {
  const v = (key: string) => (fields?.[key]?.value || '').toString().trim()
  return {
    name: v('business_name'),
    categories: [v('category') || 'Other'],
    city: v('city'),
    phone: v('phone'),
    area: v('area'),
    description: v('description'),
    website: v('website'),
    address: v('address'),
    calls: v('calls'),
    priceRange: v('price_range'),
    requestedCategory: v('requested_category'),
    notify: false,
  }
}

/** Apply a typed correction to the field set and the draft listing together. */
async function saveListingEdit(phone: string, context: any, edit: ListingEdit): Promise<{ fields: any; listing: any; value: string } | null> {
  const fields = { ...(context.fields || {}) }
  let value = edit.value
  if (edit.fieldKey === 'city') {
    const resolved = await resolveCityInput(edit.value)
    if (!resolved) {
      await sendWhatsAppMessage(
        phone,
        `⚠️ I didn't recognise "${edit.value.trim().slice(0, 60)}" as a city or town.\n\nReply with a valid city or town, e.g. *Harare*, *Bulawayo*, *Chinhoyi*.`
      )
      return null
    }
    value = resolved
  }
  setFieldValue(fields, edit.fieldKey, value)
  if (edit.fieldKey === 'category') setFieldValue(fields, 'requested_category', value)
  const listing = { ...(context.listing || {}), ...buildListingFromFields(fields) }
  await updateConversationContext(phone, { fields, listing })
  return { fields, listing, value }
}

function editConfirmation(edit: ListingEdit, nextStep: string): string {
  return `✅ Updated *${edit.label}* to: ${edit.value}\n\n${nextStep}`
}

async function startOptionalCollection(phone: string, context: any) {
  const fields = (context.fields || {}) as unknown as Record<string, { value?: string } | undefined>
  const queue = OPTIONAL_FIELDS.filter(item => item.key === 'password' || !fields[item.key]?.value)

  const optionalSaved = await setConversationState(phone, 'REGISTRATION_COLLECTING_OPTIONAL', {
    ...context,
    step: 'optional_fields',
    optionalQueue: queue.map(item => item.key),
    optionalIndex: 0,
  })
  if (!optionalSaved) {
    await sendWhatsAppMessage(phone, '⚠️ Something went wrong saving your progress. Please send your last answer again.')
    return
  }
  await sendWhatsAppMessage(phone, `🎉 All required details captured. Just a few optional extras — skip any you don't need.`)
  await askNextOptional(phone, queue.map(item => item.key), 0)
}

async function askNextOptional(phone: string, queue: string[], index: number) {
  const key = queue[index]
  if (!key) {
    const state = await getConversationState(phone)
    await showFinalReview(phone, state?.context || {})
    return
  }
  const item = OPTIONAL_FIELDS.find(i => i.key === key)
  if (!item) {
    await askNextOptional(phone, queue, index + 1)
    return
  }
  await sendInteractiveButtons(
    phone,
    `*Optional details (${index + 1}/${queue.length})*\n\n${item.prompt}`,
    [{ id: REGISTRATION_BUTTONS.skip, title: 'Skip' }]
  )
}

async function advanceOptional(phone: string, queue: string[], index: number, context: any) {
  const nextIndex = index + 1
  await updateConversationContext(phone, { optionalIndex: nextIndex })
  if (nextIndex < queue.length) {
    await askNextOptional(phone, queue, nextIndex)
    return
  }
  const state = await getConversationState(phone)
  await showFinalReview(phone, state?.context || context)
}

async function saveOptionalValue(phone: string, queue: string[], index: number, context: any, value: string) {
  const key = queue[index]
  const fields = { ...(context.fields || {}) }
  setFieldValue(fields, key, value)
  await updateConversationContext(phone, { fields })
  await advanceOptional(phone, queue, index, { ...context, fields })
}

async function handleOptionalCollection(phone: string, text: string, context: any) {
  const queue: string[] = context.optionalQueue || []
  const index = context.optionalIndex || 0
  const key = queue[index]
  if (!key) {
    await showFinalReview(phone, context)
    return
  }
  const item = OPTIONAL_FIELDS.find(i => i.key === key)
  if (!item) {
    await advanceOptional(phone, queue, index, context)
    return
  }

  const trimmed = text.trim()

  // A correction typed while an optional question is pending belongs to the
  // listing, not to that question. Without this an owner who taps "Edit
  // details" mid-way has their fix swallowed as, say, the website answer.
  const typedEdit = parseListingEdit(text)
  if (typedEdit) {
    const saved = await saveListingEdit(phone, context, typedEdit)
    if (!saved) return
    const appliedEdit = { ...typedEdit, value: saved.value }
    if (typedEdit.fieldKey === key) {
      await advanceOptional(phone, queue, index, context)
      return
    }
    await sendWhatsAppMessage(phone, editConfirmation(appliedEdit, item.prompt))
    return
  }
  if (trimmed.toLowerCase() === 'edit' || trimmed === REGISTRATION_BUTTONS.edit) {
    await sendWhatsAppMessage(
      phone,
      `✏️ To change a detail, type it like this:\n\`City: Bulawayo\`\n\n${item.prompt}`
    )
    return
  }

  if (trimmed.toLowerCase() === 'skip' || trimmed === REGISTRATION_BUTTONS.skip) {
    logOnboarding('registration_optional_skipped', { phone: maskPhone(phone), field: key })
    await advanceOptional(phone, queue, index, context)
    return
  }

  if (key === 'website' && !looksLikeWebsite(trimmed)) {
    await sendInteractiveButtons(
      phone,
      `⚠️ That doesn't look like a website link (we expect something like https://example.co.zw).\n\n${item.prompt}`,
      [{ id: REGISTRATION_BUTTONS.skip, title: 'Skip' }]
    )
    return
  }

  if (key === 'password') {
    const validation = validatePassword(trimmed)
    if (!validation.ok) {
      await sendInteractiveButtons(
        phone,
        `❌ ${validation.reason}\n\n${item.prompt}`,
        [{ id: REGISTRATION_BUTTONS.skip, title: 'Skip' }]
      )
      return
    }
    await updateConversationContext(phone, { password: trimmed })
    await advanceOptional(phone, queue, index, context)
    return
  }

  await saveOptionalValue(phone, queue, index, context, trimmed)
}

// Tell the admin that a business needs help with an international phone
// number so a human can add it to the listing by hand (the full numbers are
// included on purpose — the admin must be able to reach out directly).
async function notifyAdminsOfHandoff(phone: string, pendingPhone: string) {
  const adminPhone = process.env.ADMIN_WHATSAPP
  if (!adminPhone) return
  try {
    await sendWhatsAppMessage(
      adminPhone,
      `📞 *Handoff requested*\nBusiness ${maskPhone(phone)} asked for help with the phone number ${pendingPhone} they entered during registration. Reply on their WhatsApp chat or reach out to ${maskPhone(phone)} to arrange it.`
    )
  } catch (err) {
    logOnboarding('registration_handoff_notify_failed', {
      phone: maskPhone(phone),
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

export async function handleRegistrationMessage(phone: string, text: string, context: any) {
  const lower = text.toLowerCase().trim()

  if (lower === 'cancel' || lower === 'quit' || lower === 'stop' || lower === REGISTRATION_BUTTONS.cancel) {
    await clearConversationState(phone)
    logOnboarding('registration_cancelled', { phone: maskPhone(phone) })
    await sendWhatsAppMessage(phone, '❌ Registration cancelled. Type *register* whenever you are ready to start again.')
    return
  }

  // Non-ZW phone captured and pending a decision (ask admin / change
  // number / talk to team). Buttons above re-enter this branch.
  if (context.pendingPhone) {
    const pendingPhone = context.pendingPhone
    if (text === REGISTRATION_BUTTONS.talkAdmin || lower === 'help' || lower === 'help me') {
      logOnboarding('registration_handoff_requested', { phone: maskPhone(phone) })
      await notifyAdminsOfHandoff(phone, pendingPhone)
      await sendWhatsAppMessage(
        phone,
        `👋 *We'll help you get it right.*\n\nA member of our team can add your details by hand — just tap below and say hello:\n\n👉 https://wa.me/263773791864\n\nWe've been notified and will reach out to you too. Registration is paused — you can also use the buttons above to continue without help.`
      )
      return
    }
    if (text === REGISTRATION_BUTTONS.askAdminPermission) {
      logOnboarding('registration_nonzw_admin_ok', { phone: maskPhone(phone) })
      await notifyAdminsOfHandoff(phone, pendingPhone)
      await handleFieldCollection(phone, pendingPhone, { ...context, pendingPhone: undefined, adminPermissionRequested: true })
      return
    }
    if (text === REGISTRATION_BUTTONS.changePhone) {
      logOnboarding('registration_nonzw_change_phone', { phone: maskPhone(phone) })
      await setConversationState(phone, 'REGISTRATION_COLLECTING_FIELDS', { ...context, pendingPhone: undefined })
      await sendWhatsAppMessage(phone, `🔁 No problem.\n\n${getPromptForField('phone')}`)
      return
    }
    if (classifyPhone(text) !== 'bad') {
      await handleFieldCollection(phone, text, { ...context, pendingPhone: undefined })
      return
    }
    await sendWhatsAppMessage(phone, `⚠️ The number ${pendingPhone} is still pending. Tap a button above to continue, or type *cancel* to abort.`)
    return
  }

  // A Flow that was opened previously and has not completed: if the user
  // sends a chat message instead of completing the Flow, fall back to the
  // image-first chatbot path rather than leaving them stuck.
  if (context.step === 'flow_active') {
    logOnboarding('flow_fallback_chat', { phone: maskPhone(phone) })
    await sendPlanChoice(phone)
    return
  }

  if (context.step === 'choose_plan') {
    const chosen = await chooseRegistrationPlan(phone, text)
    if (!chosen) {
      await sendPlanChoice(phone)
    }
    return
  }

  if (context.step === 'choose_material' || context.step === 'awaiting_photo') {
    if (lower === 'skip' || lower === 'manual' || lower === 'enter manually' || lower === REGISTRATION_BUTTONS.skip) {
      logOnboarding('registration_skip_upload', { phone: maskPhone(phone) })
      await startManualCollection(phone, context)
      const first = (REQUIRED_FIELDS[0] as RequiredField)
      await sendWhatsAppMessage(
        phone,
        `📝 *Manual Registration (1/5)*\n\n${getPromptForField(first)}\n\n(Type *cancel* at any time to abort)`
      )
      return
    }

    if (lower === 'send picture' || lower === 'picture' || lower === 'photo' || lower === 'upload' || lower === REGISTRATION_BUTTONS.upload) {
      await updateConversationContext(phone, { step: 'awaiting_photo' })
      await sendWhatsAppMessage(
        phone,
        `📷 Send the picture now as a photo in this chat.\n\nIt can be a business card, flyer, banner, advert, menu or poster. Type *skip* instead to enter details manually.`
      )
      return
    }

    // Anything else before a choice: keep the upload option in front of them.
    await sendImageFirst(phone, context.approvedPlan || '1m')
    return
  }

  if (context.state === 'REGISTRATION_COLLECTING_FIELDS' || context.step === 'collecting_fields' || context.step === 'collecting_missing') {
    await handleFieldCollection(phone, text, context)
    return
  }

  if (context.step === 'optional_fields') {
    await handleOptionalCollection(phone, text, context)
    return
  }

  if (context.step === 'review_extracted') {
    if (lower === 'proceed' || lower === 'yes' || lower === 'continue' || lower === 'ok' || lower === REGISTRATION_BUTTONS.proceed) {
      await startOptionalCollection(phone, context)
      return
    }
    if (lower === 'edit' || lower === REGISTRATION_BUTTONS.edit) {
      await sendWhatsAppMessage(
        phone,
        `✏️ To change a detail, just type it:\n\`City: Bulawayo\`\n\n(The \`edit City: Bulawayo\` style works too.)\n\nThen type *proceed*.`
      )
      return
    }
    // Accept both "edit City: Bulawayo" and the plain "City: Bulawayo".
    const typedEdit = parseListingEdit(text)
    if (typedEdit) {
      const saved = await saveListingEdit(phone, context, typedEdit)
      if (!saved) return
      const appliedEdit = { ...typedEdit, value: saved.value }
      await sendWhatsAppMessage(
        phone,
        editConfirmation(appliedEdit, 'Type *proceed* when ready, or keep editing (e.g. `City: Bulawayo`).')
      )
      return
    }

    await sendWhatsAppMessage(
      phone,
      `Type *proceed* to review your listing, or change a detail by typing it (e.g. \`City: Bulawayo\`).`
    )
    return
  }

  // Final review stage
  if (context.step === 'final_review') {
    if (lower === 'publish' || lower === 'submit' || lower === 'yes' || lower === REGISTRATION_BUTTONS.publish) {
      await submitRegistration(phone, context)
      return
    }
    if (lower === 'edit' || lower === REGISTRATION_BUTTONS.edit) {
      await sendWhatsAppMessage(
        phone,
        `✏️ To change a detail, just type it:\n\`City: Bulawayo\`\n\n(The \`edit City: Bulawayo\` style works too.)\n\nThen tap or type *publish*.`
      )
      return
    }
    // Accept both "edit City: Bulawayo" and the plain "City: Bulawayo".
    const passwordEdit = text.match(/^(?:edit\s+)?password\s*:\s*([\s\S]+)$/i)
    if (passwordEdit) {
      const fieldValue = passwordEdit[1].trim()
      const listing = context.listing || {}
      const validation = validatePassword(fieldValue)
      if (!validation.ok) {
        await sendWhatsAppMessage(
          phone,
          `❌ ${validation.reason}\n\nTry again: \`Password: YourChoice123\``
        )
        return
      }
      await updateConversationContext(phone, { password: fieldValue })
      const fresh = await getConversationState(phone)
      await showFinalReview(phone, { ...(fresh?.context || context), listing, password: fieldValue })
      return
    }

    const typedEdit = parseListingEdit(text)
    if (typedEdit) {
      const saved = await saveListingEdit(phone, context, typedEdit)
      if (!saved) return
      const fresh = await getConversationState(phone)
      await showFinalReview(phone, { ...(fresh?.context || context), ...saved })
      return
    }

    await sendWhatsAppMessage(phone, `Type *publish* to submit your listing, or change a detail by typing it (e.g. \`City: Bulawayo\`).`)
  }
}

function setFieldValue(fields: any, key: string, value: string) {
  fields[key] = { value, confidence: 1.0, status: 'suggested' }
}

export async function handleRegistrationImage(phone: string, imageBytes: Uint8Array, caption: string) {
  // Capture the plan before overwriting state: the processing state below
  // replaces the whole context, and losing the plan here silently downgraded
  // an image-first trial registration to "paid".
  const previous = await getConversationState(phone)
  const approvedPlan = previous?.context?.approvedPlan as 'trial' | PlanType | undefined
  const trialRequested = previous?.context?.trialRequested === true || approvedPlan === 'trial'

  await setConversationState(phone, 'REGISTRATION_PROCESSING_IMAGE', {
    step: 'processing',
    approvedPlan,
    trialRequested,
  })
  logOnboarding('registration_image_received', { phone: maskPhone(phone) })
  await sendWhatsAppMessage(phone, `🔍 Reading your business material with AI... Please give us a moment.`)

  try {
    const outcome = await analyseBusinessMaterial([imageBytes], CATEGORY_NAMES)

    if (!outcome.ok) {
      await setConversationState(phone, 'REGISTRATION_AWAITING_IMAGE', {
        step: 'choose_material',
        approvedPlan,
        trialRequested,
      })
      logOnboarding('registration_image_failed', { phone: maskPhone(phone), reason: outcome.reason })
      await sendInteractiveButtons(
        phone,
        `⚠️ *We couldn't read the information in that image.*\n\n` +
          `You can try another picture or enter your details manually.`,
        [
          { id: REGISTRATION_BUTTONS.upload, title: '📷 Try another picture' },
          { id: REGISTRATION_BUTTONS.skip, title: 'Enter manually' },
        ]
      )
      return
    }

    const draft = outcome.draft
    const fields = draft.fields

    // Check mandatory fields using the same list the collector uses.
    const missing = REQUIRED_FIELDS.filter(key => !fields[key]?.value)

    // Format found vs missing summary
    const foundLines: string[] = []
    const missingLines: string[] = []

    for (const key of REQUIRED_FIELDS) {
      if (fields[key]?.value) foundLines.push(`✓ ${FIELD_LABELS[key]}: ${fields[key].value}`)
      else missingLines.push(`○ ${FIELD_LABELS[key]}`)
    }
    if (fields.website?.value) foundLines.push(`✓ Website: ${fields.website.value}`)
    if (fields.address?.value) foundLines.push(`✓ Address: ${fields.address.value}`)
    if (fields.area?.value) foundLines.push(`✓ Area: ${fields.area.value}`)

    let msg = `🔍 *We've read your business information!*\n\nHere is what we found:\n\n` + foundLines.join('\n')

    if (missingLines.length > 0) {
      msg += `\n\nWe couldn't identify:\n\n` + missingLines.join('\n')
    }

    if (missing.length > 0) {
      await setConversationState(phone, 'REGISTRATION_COLLECTING_FIELDS', {
        step: 'collecting_missing',
        approvedPlan,
        trialRequested,
        draft,
        fields,
        missing,
        currentMissingIndex: 0,
      })
      logOnboarding('registration_image_extracted', { phone: maskPhone(phone), missing: missing.length })
      msg += `\n\nLet's complete the missing details.\n\n` + getPromptForField(missing[0])
      await sendWhatsAppMessage(phone, msg)
      return
    }

    await setConversationState(phone, 'REGISTRATION_REVIEW_EXTRACTED', {
      step: 'review_extracted',
      approvedPlan,
      trialRequested,
      draft,
      fields,
      missing: [],
    })
    logOnboarding('registration_image_extracted', { phone: maskPhone(phone), missing: 0 })

    msg += `\n\nAll required information found. Please review it above and confirm.`
    await sendInteractiveButtons(phone, msg, [
      { id: REGISTRATION_BUTTONS.proceed, title: '✅ Looks good' },
      { id: REGISTRATION_BUTTONS.edit, title: '✏️ Edit details' },
    ])
  } catch (err) {
    console.error('[bot-registration] Image analysis error:', err)
    await setConversationState(phone, 'REGISTRATION_AWAITING_IMAGE', {
      step: 'choose_material',
      approvedPlan,
      trialRequested,
    })
    await sendInteractiveButtons(
      phone,
      `⚠️ An error occurred while processing your image. Please try again or enter details manually.`,
      [
        { id: REGISTRATION_BUTTONS.upload, title: '📷 Try another picture' },
        { id: REGISTRATION_BUTTONS.skip, title: 'Enter manually' },
      ]
    )
  }
}

function getPromptForField(field: string): string {
  switch (field) {
    case 'business_name':
      return `What is your business name?`
    case 'category':
      return `Which category best describes your business? (e.g. Food & Restaurant, Hardware, Clothing & Fashion)`
    case 'phone':
      return `Which phone number should customers use on WhatsApp?`
    case 'city':
      return `📍 Which city or town is your business in?`
    case 'description':
      return `In a few words, what products or services does your business offer?`
    default:
      return `Please provide: ${field}`
  }
}

async function handleFieldCollection(phone: string, text: string, context: any) {
  const fields = context.fields || {}
  let missing: string[] = [...(context.missing || [])]
  const index = context.currentMissingIndex || 0

  // If the user typed a passage (or several details at once), let Gemini
  // extract every field it can find so the asked question can be skipped.
  let usedExtraction = false
  const looksLikePassage = text.includes(',') || text.includes('\n') || text.trim().length > 50
  if (hasGeminiKey() && looksLikePassage) {
    const extracted = await extractRegistrationEntities(text, CATEGORY_NAMES)
    if (extracted) {
      for (const key of ['business_name', 'category', 'city', 'area', 'description', 'website', 'address', 'email'] as const) {
        const val = (extracted as Record<string, string>)[key]
        if (typeof val === 'string' && val.trim() && !fields?.[key]?.value) {
          setFieldValue(fields, key, key === 'category' ? (matchCategory(val) || val) : val.trim())
        }
      }
      // A number in the message text never becomes the WhatsApp number.
      if (!fields?.phone?.value) setFieldValue(fields, 'phone', phone)
      missing = (REQUIRED_FIELDS as readonly string[]).filter(k => !fields?.[k]?.value) as string[]
      usedExtraction = true
    }
  }

  // Capture an email if the owner slipped one into their answer, even when
  // it isn't the field being asked for.
  const emailMatch = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)
  if (emailMatch && !fields?.email?.value) {
    setFieldValue(fields, 'email', emailMatch[0])
  }

  if (!usedExtraction) {
    const currentFieldKey = missing[index]
    // "Name: X" is a correction while questions are still being asked, unless
    // the label is the question on screen — then it is simply the answer.
    const typedEdit = parseListingEdit(text)
    if (typedEdit && typedEdit.fieldKey !== currentFieldKey) {
      const saved = await saveListingEdit(phone, context, typedEdit)
      if (!saved) return
      const appliedEdit = { ...typedEdit, value: saved.value }
      await sendWhatsAppMessage(
        phone,
        editConfirmation(appliedEdit, getPromptForField(currentFieldKey || ''))
      )
      return
    }

    if (currentFieldKey) {
      if (currentFieldKey === 'phone' && classifyPhone(text) === 'nonzw') {
        const guardedSaved = await setConversationState(phone, 'REGISTRATION_COLLECTING_FIELDS', { ...context, pendingPhone: text })
        if (!guardedSaved) {
          await sendWhatsAppMessage(phone, '⚠️ Something went wrong saving your answer. Please send your phone number again.')
          return
        }
        logOnboarding('registration_nonzw_phone_flagged', { phone: maskPhone(phone) })
        await sendInteractiveButtons(
          phone,
          `⚠️ *The number ${text} doesn't look like a Zimbabwean number.*\n\nHow would you like to continue? Our team can also add it to your listing by hand.`,
          [
            { id: REGISTRATION_BUTTONS.askAdminPermission, title: '✅ Ask admin for help' },
            { id: REGISTRATION_BUTTONS.changePhone, title: '🔁 Use a different number' },
            { id: REGISTRATION_BUTTONS.talkAdmin, title: '💬 Talk to our team' },
          ]
        )
        return
      }
      // A category is applied only when the words are unambiguous (exact, a
      // one-letter typo, or the same words with filler removed). Otherwise the
      // owner's wording is kept and a request goes to the admin - the listing is
      // never filed under a guess without a human seeing it.
      let answer = text
      let categoryNote = ''
      if (currentFieldKey === 'category') {
        const decision = categoryDecision(text, await getApprovedCategories())
        answer = decision.category
        if (decision.applied === 'unresolved') {
          setFieldValue(fields, 'requested_category', decision.requested)
          categoryNote = `📝 Noted: *${decision.requested}* is not a category yet - I've sent it to our team, who will confirm it.`
        }
      }
      if (currentFieldKey === 'city') {
        const resolved = await resolveCityInput(text)
        if (!resolved) {
          await sendWhatsAppMessage(
            phone,
            `⚠️ I didn't recognise "${text.trim().slice(0, 60)}" as a city or town.\n\nReply with your city or town, e.g. *Harare*, *Bulawayo*, *Chinhoyi*.`
          )
          return
        }
        answer = resolved
      }
      setFieldValue(fields, currentFieldKey, answer)
      if (categoryNote) await sendWhatsAppMessage(phone, categoryNote)
    }
  }

  const nextMissingIndex = usedExtraction ? 0 : index + 1
  if (nextMissingIndex < missing.length) {
    const advancedSaved = await setConversationState(phone, 'REGISTRATION_COLLECTING_FIELDS', {
      ...context,
      fields,
      missing,
      currentMissingIndex: nextMissingIndex,
    })
    if (!advancedSaved) {
      await sendWhatsAppMessage(phone, '⚠️ Something went wrong saving your answer. Please send it again.')
      return
    }
    await sendWhatsAppMessage(
      phone,
      `✅ Saved.\n\n${getPromptForField(missing[nextMissingIndex])}\n\n(${nextMissingIndex + 1}/${missing.length})`
    )
    return
  }

  // All required fields collected — collect the optional details next.
  await startOptionalCollection(phone, { ...context, fields, missing, currentMissingIndex: missing.length })
}


async function showFinalReview(phone: string, context: any) {
  const f = context.fields || {}

  const name = f.business_name?.value || 'Not set'
  const category = f.category?.value || 'Other'
  const city = f.city?.value || 'Harare'
  const phoneVal = f.phone?.value || phone
  const area = f.area?.value || ''
  const description = f.description?.value || ''
  const website = f.website?.value || ''
  const address = f.address?.value || ''
  const calls = f.calls?.value || ''
  const requestedCategory = f.requested_category?.value || ''
  const phoneWarning =
    classifyPhone(phoneVal) === 'nonzw'
      ? `⚠️ Phone: ${phoneVal} is not a Zimbabwean number — our team will help add it correctly.\n`
      : ''

  const listing = buildListingFromFields({ ...f, phone: { value: phoneVal }, city: { value: city } })

  const reviewSaved = await setConversationState(phone, 'REGISTRATION_FINAL_REVIEW', {
    ...context,
    step: 'final_review',
    fields: f,
    listing,
  })
  if (!reviewSaved) {
    await sendWhatsAppMessage(phone, '⚠️ Something went wrong saving your listing. Please send "done" again.')
    return
  }

  await sendInteractiveButtons(
    phone,
    `🏪 *Your listing — Ready to submit*\n\n` +
      `${phoneWarning}` +
      `✓ Name: ${name}\n` +
      `✓ Category: ${category}\n` +
      `✓ City: ${city}\n` +
      `✓ Phone: ${phoneVal}\n` +
      `${calls ? `✓ Calls: ${calls}\n` : ''}` +
      `${requestedCategory ? `· Category you described: ${requestedCategory} (our team confirms this)\n` : ''}` +
      `${area ? `✓ Area: ${area}\n` : ''}` +
      `${description ? `✓ Description: ${description}\n` : ''}` +
      `${website ? `✓ Website: ${website}\n` : ''}` +
      `${address ? `✓ Address: ${address}\n` : ''}` +
      `${context.password ? '✓ Portal password: set\n' : ''}` +
      `\nActivation: ${context.approvedPlan === 'trial' ? TRIAL_PLAN_LABEL + ' (starts when an admin approves)' : `Paid — USD ${formatUsd(PLAN_CONFIG['1m'].price)}/month`}\n\n` +
      `Reply \`City: Bulawayo\` to change a detail (or \`edit City: Bulawayo\`).\n` +
      `Tap *🚀 Publish listing* when ready.`,
    [
      { id: REGISTRATION_BUTTONS.publish, title: '🚀 Publish listing' },
      { id: REGISTRATION_BUTTONS.cancel, title: '❌ Cancel' },
    ]
  )
}

async function submitRegistration(phone: string, context: any) {
  if (context.submitting) {
    logOnboarding('registration_duplicate_submit_blocked', { phone: maskPhone(phone) })
    await sendWhatsAppMessage(phone, `⏳ Your listing is already being submitted. Please wait a moment.`)
    return
  }

  const listingData = context.listing || {}
  const name = (listingData.name || '').trim()
  const phoneValue = listingData.phone || phone

  await setConversationState(phone, 'REGISTRATION_PROCESSING_IMAGE', {
    ...context,
    step: 'submitting',
    submitting: true,
  })

  // One listing per business identity: a second pending/active listing with
  // the same name and phone is not created.
  if (name) {
    const supabase = getSupabase()
    const { data: duplicate } = await supabase
      .from('businesses')
      .select('id')
      .ilike('name', name)
      .eq('phone', phoneValue)
      .in('payment_status', ['pending', 'active'])
      .maybeSingle()

    if (duplicate) {
      logOnboarding('registration_duplicate_listing_blocked', { phone: maskPhone(phone) })
      await clearConversationState(phone)
      await sendWhatsAppMessage(
        phone,
        `ℹ️ *A listing with these details already exists.*\n\n` +
          `Your existing listing is pending review or already live. ` +
          `Edit it from your portal, or contact support if you need another branch listed.`
      )
      return
    }
  }

  const result = await createListing({
    name: listingData.name,
    categories: listingData.categories || ['Other'],
    city: listingData.city || 'Harare',
    phone: listingData.phone || phone,
    areas: listingData.area ? [listingData.area] : [],
    description: listingData.description || '',
    website: listingData.website || '',
    address: listingData.address || '',
    email: listingData.email || '',
    voicePhone: listingData.calls || '',
    requestedCategory: listingData.requestedCategory || '',
    generateSite: !listingData.website,
  })

  if ('error' in result) {
    await setConversationState(phone, 'REGISTRATION_FINAL_REVIEW', { ...context, step: 'final_review', submitting: false })
    await sendWhatsAppMessage(phone, `❌ Error creating listing: ${result.error}\n\nPlease type *publish* to try again or *cancel*.`)
    return
  }

  // Push admin-review requests for any unapproved city / area (mirrors the
  // web form's feature requests). When an admin verifies the business, these
  // are auto-approved and the location lands in the cities/areas tables.
  try {
    const newRequests = await autoRequestUnapprovedFeatures(result.id, {
      categories: result.categories,
      city: result.city || '',
      areas: listingData.area ? [listingData.area] : [],
      requestedCategory: listingData.requestedCategory || '',
    })
    const adminNotice = adminRequestNotice(result.name, result.businessId, newRequests)
    if (adminNotice && process.env.ADMIN_WHATSAPP) {
      const hasCategoryRequest = newRequests.some(l => l.startsWith('category:'))
      await sendAdminNotice(
        process.env.ADMIN_WHATSAPP,
        adminNotice,
        reviewRequestButtons(result.name, hasCategoryRequest)
      ).catch(() => {})
    }
  } catch (err) {
    logOnboarding('auto_location_request_failed', {
      phone: maskPhone(phone),
      error: err instanceof Error ? err.message : String(err),
    })
  }

  // Ping the admin on WhatsApp for every new listing (the wizard publish path
  // sends the same card) — with the verify commands ready to copy.
  if (process.env.ADMIN_WHATSAPP) {
    const cats = Array.isArray(result.categories) ? result.categories.join(', ') : ''
    await sendAdminNotice(
      process.env.ADMIN_WHATSAPP,
      submissionNoticeBody({
        title: '🆕 NEW BUSINESS PENDING VERIFICATION',
        name: result.name,
        code: result.businessId,
        category: cats,
        location: result.city || '',
        phone: listingData.phone || phone,
        extra: [
          ...(listingData.calls ? [`Calls: ${listingData.calls}`] : []),
          ...(listingData.requestedCategory
            ? [`Owner described category as: ${listingData.requestedCategory}`]
            : []),
        ],
      }),
      pendingVerificationButtons(result.name)
    ).catch(() => {})
  }

  const fullPhone = toFullPhone('+263', listingData.phone || phone)
  let portalLine = `🔐 Your portal is where you edit your listing & website, get business card + QR code templates, and see your stats.\nSet your password online (opens a web page, uses data): ${SITE_URL}/account-setup?token=${result.editToken}`

  if (context.password) {
    try {
      const response = await fetch(`${SITE_URL}/api/account/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          edit_token: result.editToken,
          phone: fullPhone,
          password: context.password,
        }),
      })
      if (response.ok) {
        portalLine = `✅ Portal account created — log in at ${SITE_URL}/login with your number and password.\nInside: edit your listing & website, business card + QR code templates, stats.`
      } else {
        logOnboarding('portal_account_create_failed', {
          phone: maskPhone(phone),
          status: response.status,
        })
      }
    } catch (err) {
      logOnboarding('portal_account_create_failed', {
        phone: maskPhone(phone),
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  // Record a trial *request* only. The 90 days start later, when an admin
  // approves/publishes the listing — never now.
  let trialRequested = false
  if (context.approvedPlan === 'trial') {
    const request = await requestTrial(result.id)
    trialRequested = request.ok
    if (!request.ok) {
      logOnboarding('trial_request_failed', { phone: maskPhone(phone), error: request.error })
    }
  }

  // The registration session ends here; the listing is now in review. Keeping
  // AWAITING_ADMIN_REVIEW (rather than deleting state) also prevents a second
  // registration session from being started by a stray message.
  await setConversationState(phone, 'AWAITING_ADMIN_REVIEW', {
    businessId: result.id,
    businessName: result.name,
    businessSlug: result.slug,
    approvedPlan: context.approvedPlan || '1m',
    trialRequested,
    city: listingData.city || '',
  })
  logOnboarding('registration_submitted', {
    phone: maskPhone(phone),
    businessId: result.businessId,
    plan: context.approvedPlan || '1m',
    trialRequested,
  })

  const activationLine = trialRequested
    ? `\n\n🆓 *${TRIAL_PLAN_LABEL} requested.* It starts only after our team approves and publishes your listing, and runs for 90 days with no payment.`
    : `\n\n💳 Activation: USD ${formatUsd(PLAN_CONFIG['1m'].price)}/month after approval.`

  await sendWhatsAppMessage(
    phone,
    `🎉 *Listing Submitted Successfully!*\n\n` +
      `Your business *${result.name}* has been submitted for review.\n` +
      `Business ID: ${result.businessId}\n` +
      `Username: @${result.username}\n\n` +
      `Our team will review your listing within 24 hours.` +
      activationLine +
      `\n\n${portalLine}\n` +
      `✏️ Edit anytime: ${SITE_URL}/edit?token=${result.editToken}`
  )
}

/** Exported for the webhook's Flow-completion path and tests. */
export function registrationPlanForTrial(status?: TrialStatus | null): boolean {
  return status === 'requested'
}
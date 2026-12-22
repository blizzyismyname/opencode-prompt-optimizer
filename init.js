const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

const PROMPT_STORE = "optimizer-prompt"
const MODEL_STORE = "optimizer-model"
const SETTINGS_PAGE_ID = "settings"
const DRAFT_PLACEHOLDER = "{{draft}}"
const CONTEXT_PLACEHOLDER = "{{context}}"
const MAX_PROMPT_LENGTH = 20000
const MAX_CONTEXT_TURNS = 2
const MAX_CONTEXT_TURN_CHARS = 700

const DEFAULT_INSTRUCTION = [
  "You are a prompt optimizer. Rewrite the user's rough request into a clear, structured, directly executable prompt for an AI coding agent.",
  "",
  "Rules:",
  "- Do not answer or perform the request. Only rewrite the prompt.",
  "- Use the previous conversation only to understand what the draft refers to; never rewrite, answer, or include that conversation in the output.",
  "- Reply in the same language as the user's draft.",
  "- Return ONLY the rewritten prompt. No preamble, no extra text, no outer code fence.",
  "- Be faithful: do not invent facts, technologies, file names, or requirements that the draft does not imply.",
  "- Keep it concise and useful: expand vague parts into specific, testable requirements without adding generic filler.",
  "- Use short Markdown sections and bullet lists when they help. Pick sections that fit the request; typical sections are Goal, Context, Scope, Requirements, Constraints, Deliverables, and Acceptance criteria (write headings in the user's language).",
  "- If the draft is already structured, keep its structure and improve clarity.",
  "- Preserve placeholders such as [[ref1]] and [[cmd]] exactly as written. Never translate, rename, or drop them.",
  "- Preserve code snippets, file paths, identifiers, URLs, and commands verbatim.",
].join("\n")

const DEFAULT_PROMPT_TEMPLATE =
  DEFAULT_INSTRUCTION +
  "\n\nPrevious conversation (context only, do not rewrite):\n<<<\n" +
  CONTEXT_PLACEHOLDER +
  "\n>>>\n\nUser's draft:\n<<<\n" +
  DRAFT_PLACEHOLDER +
  "\n>>>"

const DEFAULT_PROMPT_TEMPLATE_NO_CONTEXT =
  DEFAULT_INSTRUCTION + "\n\nUser's draft:\n<<<\n" + DRAFT_PLACEHOLDER + "\n>>>"

function validatePromptTemplate(text) {
  if (typeof text !== "string") {
    return { ok: false, error: "Prompt must be text." }
  }
  const trimmed = text.trim()
  if (!trimmed) {
    return { ok: false, error: "Prompt cannot be empty. Use Reset to default to restore the built-in prompt." }
  }
  if (trimmed.length > MAX_PROMPT_LENGTH) {
    return {
      ok: false,
      error: `Prompt is too long (${trimmed.length} characters). Maximum is ${MAX_PROMPT_LENGTH} characters.`,
    }
  }
  const parts = trimmed.split(DRAFT_PLACEHOLDER)
  if (parts.length !== 2) {
    return { ok: false, error: `Prompt must contain ${DRAFT_PLACEHOLDER} exactly once.` }
  }
  if (trimmed.split(CONTEXT_PLACEHOLDER).length > 2) {
    return { ok: false, error: `Prompt may contain ${CONTEXT_PLACEHOLDER} at most once.` }
  }
  const isDefault = trimmed === DEFAULT_PROMPT_TEMPLATE.trim()
  return {
    ok: true,
    template: isDefault ? DEFAULT_PROMPT_TEMPLATE : trimmed,
    stored: isDefault ? "" : trimmed,
  }
}

function readPromptSetting(raw) {
  if (raw === "" || raw === null || raw === undefined) {
    return { template: DEFAULT_PROMPT_TEMPLATE, custom: false, invalid: null }
  }
  const checked = validatePromptTemplate(raw)
  if (!checked.ok) {
    return { template: DEFAULT_PROMPT_TEMPLATE, custom: false, invalid: checked.error }
  }
  return { template: checked.template, custom: checked.stored !== "", invalid: null }
}

function normalizeModelSetting(raw) {
  if (raw === null || raw === undefined || raw === "") {
    return { model: null, invalid: null }
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { model: null, invalid: "Saved model setting is invalid and ignored. Using the composer model." }
  }
  const providerId = typeof raw.providerId === "string" ? raw.providerId.trim() : ""
  const modelId = typeof raw.modelId === "string" ? raw.modelId.trim() : ""
  if (!providerId || !modelId) {
    return { model: null, invalid: "Saved model setting is incomplete and ignored. Using the composer model." }
  }
  return { model: { providerId, modelId }, invalid: null }
}

function encodeModelValue(model) {
  if (!model) return ""
  return JSON.stringify([model.providerId, model.modelId])
}

function decodeModelValue(value) {
  if (typeof value !== "string" || value === "") return null
  try {
    const parsed = JSON.parse(value)
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string" &&
      parsed[0].trim() &&
      parsed[1].trim()
    ) {
      return { providerId: parsed[0].trim(), modelId: parsed[1].trim() }
    }
  } catch (e) {}
  return null
}

function sameModel(a, b) {
  if (!a || !b) return !a && !b
  return a.providerId === b.providerId && a.modelId === b.modelId
}

function clipContextText(value, max) {
  const text = String(value == null ? "" : value)
    .replace(/\r\n/g, "\n")
    .trim()
  if (text.length <= max) return text
  return text.slice(0, max).trimEnd() + "…"
}

function formatPreviousContext(turns) {
  if (!Array.isArray(turns)) return ""
  const items = []
  for (const turn of turns) {
    if (!turn || typeof turn !== "object") continue
    const role = turn.role === "user" ? "User" : turn.role === "assistant" ? "Assistant" : ""
    const text = clipContextText(turn.text, MAX_CONTEXT_TURN_CHARS)
    if (!role || !text) continue
    items.push({ role, text })
  }
  return items
    .slice(-MAX_CONTEXT_TURNS)
    .map((item) => `${item.role}: ${item.text}`)
    .join("\n")
}

function buildPrompt(masked, template, context) {
  const source =
    typeof template === "string" && template.indexOf(DRAFT_PLACEHOLDER) !== -1
      ? template
      : DEFAULT_PROMPT_TEMPLATE
  const contextText = typeof context === "string" ? context : ""
  if (source === DEFAULT_PROMPT_TEMPLATE && !contextText) {
    return DEFAULT_PROMPT_TEMPLATE_NO_CONTEXT.replace(DRAFT_PLACEHOLDER, () => masked)
  }
  if (source.indexOf(CONTEXT_PLACEHOLDER) !== -1) {
    return source.replace(/\{\{(?:draft|context)\}\}/g, (token) =>
      token === DRAFT_PLACEHOLDER ? masked : contextText
    )
  }
  const prompt = source.replace(DRAFT_PLACEHOLDER, () => masked)
  if (!contextText) return prompt
  return (
    prompt +
    "\n\nPrevious conversation (context only, do not rewrite):\n<<<\n" +
    contextText +
    "\n>>>"
  )
}

function missingPlaceholders(text, refs, cmd) {
  const missing = []
  const value = String(text)
  for (let i = 1; i <= refs.length; i++) {
    const token = `[[ref${i}]]`
    if (value.indexOf(token) === -1) missing.push(token)
  }
  if (cmd && value.indexOf("[[cmd]]") === -1) missing.push("[[cmd]]")
  return missing
}

function defaultRuntime() {
  return { busy: {}, flash: {}, last: null }
}

function normalizeRuntime(raw) {
  if (!raw || typeof raw !== "object") return defaultRuntime()
  return {
    busy: raw.busy && typeof raw.busy === "object" ? { ...raw.busy } : {},
    flash: raw.flash && typeof raw.flash === "object" ? { ...raw.flash } : {},
    last: raw.last && typeof raw.last === "object" ? raw.last : null,
  }
}

function without(obj, key) {
  const next = { ...obj }
  delete next[key]
  return next
}

// Keep @mentions and a leading /command out of the model's reach: mask them as
// placeholders, then put the original tokens back into the rewritten prompt.
function maskDraft(text) {
  const refs = []
  let masked = String(text).replace(/(^|\s)(@[^\s]+)/g, (match, lead, token) => {
    const parts = /^(.*?)([.,;:!?)\]]*)$/.exec(token)
    const core = parts[1]
    const tail = parts[2]
    refs.push(core)
    return `${lead}[[ref${refs.length}]]${tail}`
  })
  let cmd = null
  masked = masked.replace(/^(\s*)(\/[A-Za-z0-9_-]+)/, (match, lead, token) => {
    cmd = token
    return `${lead}[[cmd]]`
  })
  return { masked, refs, cmd }
}

function restoreDraft(text, refs, cmd) {
  let out = String(text).replace(/\[\[ref(\d+)\]\]/g, (match, n) => {
    const value = refs[Number(n) - 1]
    return value === undefined ? match : value
  })
  if (cmd) out = out.replace(/\[\[cmd\]\]/g, cmd)
  return out
}

function cleanResult(raw) {
  let text = String(raw == null ? "" : raw).trim()
  const fence = /^```[^\n]*\n([\s\S]*?)\n```$/.exec(text)
  if (fence) text = fence[1].trim()
  return text
}

module.exports = plugin.defineWindow((ctx) => {
  const Composer = ctx.GetService("Composer")
  const Server = ctx.GetService("Server")
  const Toast = ctx.GetService("Toast")
  const System = ctx.GetService("System")
  const Sessions = ctx.GetService("Sessions")
  const Store = ctx.GetService("Store")
  const Models = ctx.GetService("Models")
  const Layout = ctx.GetService("Layout")
  const Timeline = ctx.GetService("Timeline")

  const runtimeStore = Store.Memory("runtime", defaultRuntime())
  const promptStore = Store.Value(PROMPT_STORE, "")
  const modelStore = Store.Value(MODEL_STORE, null)
  const changed = ctx.CreateSignal()
  let pillHandle = null
  let promptNotice = null
  let modelNotice = null

  const initialPrompt = readPromptSetting(promptStore.Get())
  const promptEditor = ctx.CreateEditor(initialPrompt.template)
  let syncedEditorText = promptEditor.Text()

  function runtime() {
    return normalizeRuntime(runtimeStore.Get())
  }

  function commit(next) {
    runtimeStore.Set(next)
    try {
      changed.Fire()
    } catch (e) {}
    try {
      if (pillHandle && pillHandle.Refresh) pillHandle.Refresh()
    } catch (e) {}
  }

  function refreshSettings() {
    try {
      changed.Fire()
    } catch (e) {}
  }

  function sessionKeyFor(props) {
    if (props && props.sessionId) return props.sessionId
    try {
      const routed = Sessions.Routed()
      if (routed) return routed.id
    } catch (e) {}
    return "composer"
  }

  function scheduleFlashClear(key) {
    try {
      task.delay(2.5, () => {
        const st = runtime()
        if (!st.flash[key]) return
        commit({ ...st, flash: without(st.flash, key) })
      })
    } catch (e) {}
  }

  function finish(key, patch) {
    const st = runtime()
    const flash = patch && patch.flash ? { ...st.flash, [key]: patch.flash } : { ...st.flash }
    const next = { ...st, busy: without(st.busy, key), flash }
    if (patch && patch.last) next.last = patch.last
    commit(next)
  }

  function draftFromComposer() {
    const text = Composer.Text() || ""
    const trimmed = text.trim()
    if (trimmed === "/optimize") return ""
    if (trimmed.startsWith("/optimize ")) return trimmed.slice("/optimize ".length)
    return text
  }

  function readPreviousContext(props) {
    try {
      if (!Timeline || typeof Timeline.Turns !== "function") return ""
      let sessionId = props && typeof props.sessionId === "string" ? props.sessionId : ""
      if (!sessionId) {
        const routed = Sessions.Routed()
        if (routed && routed.id) sessionId = routed.id
      }
      if (!sessionId) return ""
      return formatPreviousContext(Timeline.Turns(sessionId))
    } catch (e) {
      return ""
    }
  }

  function restoreLastDraft(last) {
    try {
      if (Composer.Active()) {
        Composer.SetText(last.original)
        try {
          Composer.Focus()
        } catch (e) {}
        return true
      }
    } catch (e) {}
    return false
  }

  function safeModelList() {
    try {
      if (!Models || typeof Models.List !== "function") return []
      const list = Models.List()
      if (!Array.isArray(list)) return []
      return list.filter(
        (m) => m && typeof m.providerId === "string" && typeof m.modelId === "string" && m.providerId && m.modelId
      )
    } catch (e) {
      return []
    }
  }

  function resolveOptimizerModel() {
    const state = normalizeModelSetting(modelStore.Get())
    if (state.model) {
      const fixed = state.model
      const available = safeModelList().some((m) => sameModel(m, fixed))
      if (!available) {
        throw new Error(
          `The configured optimizer model is unavailable: ${fixed.providerId}/${fixed.modelId}. Choose another model in Settings or switch to "Follow composer model".`
        )
      }
      return { id: fixed.modelId, providerID: fixed.providerId }
    }
    try {
      const model = Composer.Model()
      if (model && model.providerId && model.modelId) {
        const ref = { id: model.modelId, providerID: model.providerId }
        if (model.variant) ref.variant = model.variant
        return ref
      }
    } catch (e) {}
    return null
  }

  function savePrompt() {
    const checked = validatePromptTemplate(promptEditor.Text())
    if (!checked.ok) {
      promptNotice = { kind: "error", text: checked.error }
      refreshSettings()
      return
    }
    syncedEditorText = checked.template
    if (promptEditor.Text() !== checked.template) promptEditor.SetText(checked.template)
    promptStore.Set(checked.stored)
    promptNotice = {
      kind: "success",
      text: checked.stored === "" ? "Default prompt saved." : "Custom prompt saved.",
    }
    refreshSettings()
  }

  function resetPrompt() {
    syncedEditorText = DEFAULT_PROMPT_TEMPLATE
    promptEditor.SetText(DEFAULT_PROMPT_TEMPLATE)
    promptStore.Set("")
    promptNotice = { kind: "success", text: "Default prompt restored." }
    refreshSettings()
  }

  function setModelValue(value) {
    let next = null
    if (value !== "") {
      next = decodeModelValue(value)
      if (!next) {
        modelNotice = { kind: "error", text: "Could not read that model selection. Pick another model." }
        refreshSettings()
        return
      }
    }
    modelStore.Set(next)
    modelNotice = null
    refreshSettings()
  }

  function modelOptionLabel(entry) {
    const provider = entry.providerName || entry.providerId || "Unknown provider"
    const name = entry.name || entry.modelId || "Unknown model"
    const idPart = entry.modelId && entry.modelId !== name ? ` (${entry.modelId})` : ""
    return `${provider} — ${name}${idPart}`
  }

  function renderSettingsPage(view) {
    const promptState = readPromptSetting(promptStore.Get())
    const modelState = normalizeModelSetting(modelStore.Get())
    const models = safeModelList()
    const modelValue = encodeModelValue(modelState.model)
    const options = [{ value: "", label: "Follow composer model" }]
    const seen = new Set([""])
    let missingConfigured = false

    if (modelState.model) {
      const listed = models.some((m) => sameModel(m, modelState.model))
      if (!listed) {
        missingConfigured = true
        options.push({
          value: modelValue,
          label: `${modelState.model.providerId}/${modelState.model.modelId} (unavailable)`,
        })
        seen.add(modelValue)
      }
    }
    for (const entry of models) {
      const value = encodeModelValue(entry)
      if (seen.has(value)) continue
      seen.add(value)
      options.push({ value, label: modelOptionLabel(entry) })
    }

    const statusText = promptNotice
      ? promptNotice.text
      : promptState.custom
        ? "Custom prompt saved."
        : "Default prompt in use."
    const statusColor = promptNotice
      ? promptNotice.kind === "error"
        ? "status-danger"
        : "status-success"
      : promptState.custom
        ? "text-weak"
        : "text-weaker"

    const cardProps = { w: "full", fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 8, pad: 16, gap: 10 }

    const modelChildren = [
      ui.col({ key: "po-model-head", w: "full", gap: 4 }, [
        ui.text("Optimization model", { key: "po-model-title", size: 13, weight: "semibold" }),
        ui.text(
          "Model used to rewrite the composer draft. Follow composer model uses the current composer selection and its variant.",
          { key: "po-model-description", size: 12, color: "text-weak", w: "full", wrap: true }
        ),
      ]),
      ui.col(
        {
          key: "po-model-select-box",
          w: "full",
          fill: "surface-2",
          border: "border-base",
          borderWidth: 1,
          radius: 6,
          px: 10,
          py: 6,
        },
        [
          ui.select({
            key: "po-model-select",
            value: modelValue,
            options,
            w: "full",
            label: "Optimization model",
            placeholder: "Follow composer model",
            onChange: view.Handler((event) =>
              setModelValue(event && typeof event.value === "string" ? event.value : "")
            ),
          }),
        ]
      ),
    ]
    if (modelState.invalid) {
      modelChildren.push(
        ui.text(modelState.invalid, { key: "po-model-invalid", size: 12, color: "status-danger", w: "full", wrap: true })
      )
    }
    if (missingConfigured) {
      modelChildren.push(
        ui.text(
          `The configured model is not in the current catalog: ${modelState.model.providerId}/${modelState.model.modelId}. Pick another model or switch to Follow composer model.`,
          { key: "po-model-missing", size: 12, color: "status-warning", w: "full", wrap: true }
        )
      )
    }
    if (modelNotice) {
      modelChildren.push(
        ui.text(modelNotice.text, {
          key: "po-model-notice",
          size: 12,
          color: modelNotice.kind === "error" ? "status-danger" : "status-success",
          w: "full",
          wrap: true,
        })
      )
    }

    const pageChildren = [
      ui.col({ key: "po-model-section", w: "full", gap: 8 }, [
        ui.text("Model", { key: "po-model-heading", size: 13, weight: "semibold" }),
        ui.col({ key: "po-model-card", ...cardProps }, modelChildren),
      ]),
    ]

    const promptChildren = [
      ui.col({ key: "po-prompt-head", w: "full", gap: 4 }, [
        ui.text("Optimization prompt", { key: "po-prompt-title", size: 13, weight: "semibold" }),
        ui.text(
          "Full template sent to the model. Keep {{draft}} exactly once where the masked composer draft goes. Optional {{context}} receives minimal previous conversation context (last two turns); if omitted, that context is appended automatically. The template owns the whole prompt, including the rules that preserve [[refN]] and [[cmd]] placeholders.",
          { key: "po-prompt-help", size: 12, color: "text-weak", w: "full", wrap: true }
        ),
      ]),
    ]
    if (promptState.invalid) {
      promptChildren.push(
        ui.text("Saved prompt is invalid and ignored: " + promptState.invalid, {
          key: "po-prompt-invalid",
          size: 12,
          color: "status-danger",
          w: "full",
          wrap: true,
        })
      )
    }
    promptChildren.push(
      ui.field({
        key: "po-prompt-editor",
        editor: promptEditor,
        multiline: true,
        mono: true,
        h: 500,
        w: "full",
        label: "Optimization prompt template",
        placeholder: "Prompt template with " + DRAFT_PLACEHOLDER,
        onSubmit: view.Handler(() => savePrompt()),
      }),
      ui.row({ key: "po-prompt-actions", w: "full", align: "center", gap: 8 }, [
        ui.button({
          key: "po-prompt-save",
          text: "Save",
          variant: "primary",
          size: "small",
          onPress: view.Handler(() => savePrompt()),
        }),
        ui.button({
          key: "po-prompt-reset",
          text: "Reset to default",
          variant: "neutral",
          size: "small",
          onPress: view.Handler(() => resetPrompt()),
        }),
      ]),
      ui.text(statusText, { key: "po-prompt-status", size: 12, color: statusColor, w: "full", wrap: true })
    )

    pageChildren.push(
      ui.col({ key: "po-prompt-section", w: "full", gap: 8 }, [
        ui.text("Prompt", { key: "po-prompt-heading", size: 13, weight: "semibold" }),
        ui.col({ key: "po-prompt-card", ...cardProps }, promptChildren),
      ])
    )

    return ui.col({ key: "po-settings-page", w: "full", gap: 16, pb: 24 }, pageChildren)
  }

  async function requestRewrite(promptText, modelRef) {
    const body = { prompt: promptText }
    if (modelRef) body.model = modelRef
    const res = await Server.RequestAsync("POST", "/api/experimental/generate/text", body, { timeout: 120 })
    if (!res || !res.ok) {
      const detail = (res && (res.error || (res.json && (res.json.message || res.json.error)))) || `HTTP ${res ? res.status : 0}`
      throw new Error(String(detail))
    }
    const payload = res.json && res.json.data ? res.json.data : res.json
    return payload && typeof payload.text === "string" ? payload.text : ""
  }

  async function optimize(props, overrideInput) {
    if (!Composer.Active()) {
      Toast.Info("No active composer", "Open a session or a draft first.")
      return
    }
    const key = sessionKeyFor(props)
    const current = runtime()
    if (current.busy[key]) return

    const fromInput = typeof overrideInput === "string" && overrideInput.trim().length > 0
    const original = fromInput ? overrideInput : draftFromComposer()
    if (!original || !original.trim()) {
      Toast.Info("Nothing to optimize", "Type a draft in the composer first.")
      return
    }

    finish(key, { flash: null })
    commit({ ...runtime(), busy: { ...runtime().busy, [key]: true }, flash: without(runtime().flash, key) })

    let loadingToast = null
    function stopLoadingToast() {
      const handle = loadingToast
      loadingToast = null
      if (handle) {
        try {
          handle.Dismiss()
        } catch (e) {}
      }
    }

    try {
      const modelRef = resolveOptimizerModel()
      const handle = Toast.Show({
        title: "Optimizing prompt…",
        description: "Rewriting your draft into a structured prompt. You can keep working while it runs.",
        variant: "loading",
        persistent: true,
      })
      if (handle && typeof handle.Dismiss === "function") loadingToast = handle
      const promptState = readPromptSetting(promptStore.Get())
      const maskedDraft = maskDraft(original)
      const context = readPreviousContext(props)
      const raw = await requestRewrite(buildPrompt(maskedDraft.masked, promptState.template, context), modelRef)
      stopLoadingToast()
      const cleaned = cleanResult(raw)
      const missing = missingPlaceholders(cleaned, maskedDraft.refs, maskedDraft.cmd)
      if (missing.length) {
        throw new Error(
          `The model dropped preserved context tokens (${missing.join(", ")}). Try again or use the default prompt.`
        )
      }
      const result = restoreDraft(cleaned, maskedDraft.refs, maskedDraft.cmd).trim()
      if (!result) throw new Error("The model returned an empty response.")

      if (result.trim() === original.trim()) {
        finish(key)
        Toast.Info("Prompt already structured", "The model kept your draft as it is.")
        return
      }

      const stillActive = Composer.Active()
      let sameSession = true
      if (!fromInput && key !== "composer") {
        try {
          const routed = Sessions.Routed()
          if (routed && routed.id !== key) sameSession = false
        } catch (e) {}
      }
      const canReplace = stillActive && sameSession && (fromInput || (Composer.Text() || "") === original)
      const last = { key, original, result, at: Date.now() }

      if (canReplace) {
        Composer.SetText(result)
        try {
          Composer.Focus()
        } catch (e) {}
        finish(key, { flash: "done", last })
        scheduleFlashClear(key)
        Toast.Show({
          title: "Prompt optimized",
          description: "Review it and press Enter to send.",
          variant: "success",
          icon: "sparkles",
          duration: 12,
          actions: [
            {
              label: "Undo",
              variant: "secondary",
              run: () => {
                try {
                  restoreLastDraft(last)
                } catch (e) {}
              },
            },
            {
              label: "Copy",
              variant: "secondary",
              run: () => {
                try {
                  System.CopyText(result)
                } catch (e) {}
              },
            },
          ],
        })
      } else {
        try {
          System.CopyText(result)
        } catch (e) {}
        finish(key, { last })
        Toast.Info(
          "Prompt optimized",
          "The draft changed while optimizing, so the result was copied to the clipboard."
        )
      }
    } catch (error) {
      stopLoadingToast()
      finish(key)
      Toast.Error("Prompt optimization failed", error && error.message ? error.message : String(error))
    } finally {
      stopLoadingToast()
    }
  }

  function undoLast() {
    const st = runtime()
    const last = st.last
    if (!last) {
      Toast.Info("Nothing to undo", "No optimization has been applied yet.")
      return
    }
    if (!Composer.Active()) {
      Toast.Info("No active composer", "Open the session with the optimized prompt first.")
      return
    }
    try {
      const routed = Sessions.Routed()
      if (routed && last.key && last.key !== "composer" && routed.id !== last.key) {
        Toast.Info("Nothing to undo here", "The last optimized prompt belongs to another session.")
        return
      }
    } catch (e) {}
    restoreLastDraft(last)
    commit({ ...st, last: null })
    Toast.Info("Optimization undone", "The previous draft was restored.")
  }

  pillHandle = ctx.AddComposerPill({
    id: "optimize",
    order: 10,
    show: (props) => {
      const key = sessionKeyFor(props)
      const st = runtime()
      if (st.busy[key]) {
        return { label: "Optimizing…", icon: "optimizing", tone: "accent", title: "Optimizing prompt with the current model" }
      }
      if (st.flash[key] === "done") {
        return { label: "Optimized", icon: "check", tone: "success", title: "Prompt optimized" }
      }
      return {
        label: "Optimize prompt",
        icon: "sparkles",
        title: "Rewrite the draft into a structured prompt (uses the current model)",
      }
    },
    run: (props) => {
      task.spawn(() => optimize(props, ""))
    },
  })

  ctx.AddCommand({
    id: "optimize",
    title: "Optimize prompt",
    description: "Rewrite the composer draft into a structured prompt",
    keywords: "prompt optimize structure expand rewrite improve",
    group: "Prompt",
    slash: { name: "optimize", arguments: true },
    run: (input) => optimize(null, typeof input === "string" ? input : ""),
  })

  ctx.AddCommand({
    id: "undo",
    title: "Optimize prompt: Undo last optimization",
    description: "Restore the draft from before the last prompt optimization",
    keywords: "prompt optimize undo restore",
    group: "Prompt",
    run: () => undoLast(),
  })

  ctx.AddSetting({
    id: "configure",
    title: "Prompt optimizer settings",
    description: "Choose the optimization model and edit the optimization prompt template.",
    keywords: "prompt optimizer optimize model template draft settings",
    render: (view) =>
      ui.button({
        key: "po-open-settings",
        text: "Configure",
        variant: "neutral",
        size: "small",
        onPress: view.Handler(() => {
          try {
            if (Layout && typeof Layout.OpenSettings === "function") Layout.OpenSettings(SETTINGS_PAGE_ID)
          } catch (e) {}
        }),
      }),
  })

  ctx.AddSettingsPage({
    id: SETTINGS_PAGE_ID,
    title: "Prompt Optimizer",
    description: "Configure the model and the optimization prompt template used to rewrite composer drafts.",
    icon: "sparkles",
    render: (view) => {
      try {
        return renderSettingsPage(view)
      } catch (error) {
        return ui.text("Settings render error: " + (error && error.message ? error.message : String(error)), {
          key: "po-settings-error",
          size: 12,
          color: "status-danger",
        })
      }
    },
  })

  try {
    if (Models && Models.Changed && typeof Models.Changed.Connect === "function") {
      Models.Changed.Connect(() => refreshSettings())
    }
  } catch (e) {}
  try {
    if (promptStore.Changed && typeof promptStore.Changed.Connect === "function") {
      promptStore.Changed.Connect(() => {
        const state = readPromptSetting(promptStore.Get())
        if (promptEditor.Text() === syncedEditorText) {
          if (promptEditor.Text() !== state.template) promptEditor.SetText(state.template)
          syncedEditorText = state.template
        }
        refreshSettings()
      })
    }
  } catch (e) {}
  try {
    if (modelStore.Changed && typeof modelStore.Changed.Connect === "function") {
      modelStore.Changed.Connect(() => refreshSettings())
    }
  } catch (e) {}
})

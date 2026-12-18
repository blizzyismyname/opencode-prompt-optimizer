const plugin = require("@opencode/plugin")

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

function buildPrompt(masked) {
  return [
    "You are a prompt optimizer. Rewrite the user's rough request into a clear, structured, directly executable prompt for an AI coding agent.",
    "",
    "Rules:",
    "- Do not answer or perform the request. Only rewrite the prompt.",
    "- Reply in the same language as the user's draft.",
    "- Return ONLY the rewritten prompt. No preamble, no commentary, no outer code fence.",
    "- Be faithful: do not invent facts, technologies, file names, or requirements that the draft does not imply.",
    "- Keep it concise and useful: expand vague parts into specific, testable requirements without adding generic filler.",
    "- Use short Markdown sections and bullet lists when they help. Pick sections that fit the request; typical sections are Goal, Context, Scope, Requirements, Constraints, Deliverables, and Acceptance criteria (write headings in the user's language).",
    "- If the draft is already structured, keep its structure and improve clarity.",
    "- Preserve placeholders such as [[ref1]] and [[cmd]] exactly as written. Never translate, rename, or drop them.",
    "- Preserve code snippets, file paths, identifiers, URLs, and commands verbatim.",
    "",
    "User's draft:",
    "<<<",
    masked,
    ">>>",
  ].join("\n")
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

  const runtimeStore = Store.Memory("runtime", defaultRuntime())
  const changed = ctx.CreateSignal()
  let pillHandle = null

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

    try {
      const { masked, refs, cmd } = maskDraft(original)
      const body = { prompt: buildPrompt(masked) }
      try {
        const model = Composer.Model()
        if (model && model.providerId && model.modelId) {
          const ref = { id: model.modelId, providerID: model.providerId }
          if (model.variant) ref.variant = model.variant
          body.model = ref
        }
      } catch (e) {}

      const res = await Server.RequestAsync("POST", "/api/experimental/generate/text", body, { timeout: 120 })
      if (!res || !res.ok) {
        const detail = (res && (res.error || (res.json && (res.json.message || res.json.error)))) || `HTTP ${res ? res.status : 0}`
        throw new Error(String(detail))
      }
      const payload = res.json && res.json.data ? res.json.data : res.json
      const raw = payload && typeof payload.text === "string" ? payload.text : ""
      const result = restoreDraft(cleanResult(raw), refs, cmd).trim()
      if (!result) throw new Error("The model returned an empty response.")

      if (result === original.trim()) {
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
                  if (Composer.Active()) {
                    Composer.SetText(original)
                    Composer.Focus()
                  }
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
        Toast.Info("Prompt optimized", "The draft changed while optimizing, so the result was copied to the clipboard.")
      }
    } catch (error) {
      finish(key)
      Toast.Error("Prompt optimization failed", error && error.message ? error.message : String(error))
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
    Composer.SetText(last.original)
    try {
      Composer.Focus()
    } catch (e) {}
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
        return { label: "Optimizing…", icon: "sparkles", tone: "accent", title: "Optimizing prompt with the current model" }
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
    description: "Rewrite the composer draft into a structured, model-ready prompt",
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
})

# Prompt Optimizer

An OpenCode Desktop GUI plugin that turns a rough composer draft into a structured, model-ready prompt in one click.

Built for the new Desktop plugin API (`plugin.toml` + CommonJS `init.js`, contract `1.15`). Tested on OpenCode Desktop 2.6.3.

## Features

- **Composer pill**: a ✦ **Optimize prompt** pill above the session composer. One click rewrites the current draft using the selected composer model and replaces the text in the composer.
- **Commands**: palette entry **Optimize prompt**, slash command `/optimize` (uses the composer text) or `/optimize <text>`, and **Optimize prompt: Undo last optimization**.
- **Undo / Copy**: the success toast offers **Undo** (restore the previous draft) and **Copy** (copy the optimized prompt).
- **Preserves context tokens**: `@mentions` and a leading `/command` are masked while the model works and restored in the result. Code snippets, paths, and identifiers are kept as written.
- **Uses your current model**, including its variant (e.g. reasoning level), if selected; otherwise the server's default model.
- **Safe to interrupt**: if the draft changed while optimizing or you switched to another session, the composer is left alone and the result is copied to the clipboard instead.

## Install

1. Copy this folder into your OpenCode config directory, for example:

   ```text
   ~/.config/opencode/local-plugins/prompt-optimizer/
   ```

2. Add it to the `plugins` array in your global `~/.config/opencode/opencode.json`:

   ```jsonc
   {
     "plugins": [
       "./local-plugins/prompt-optimizer"
     ]
   }
   ```

   Relative paths resolve from the config file that contains the entry. Do not also place it in `~/.config/opencode/plugins/`, or it will be discovered twice.

3. Reload the Desktop app (or reopen the window). On first run, Desktop asks you to enable the plugin — confirm it. The plugin requests the **`server-write`** capability because it calls the model through the local server.

## How it works

The pill and commands send the draft to the server's stateless text generation endpoint:

```text
POST /api/experimental/generate/text
{ "prompt": "...", "model": { "id": "...", "providerID": "...", "variant": "..." } }
```

The model is instructed to return only the rewritten prompt in the draft's language, with concise sections as needed (goal, context, requirements, constraints, acceptance criteria), without inventing facts or answering the request. The plugin strips an outer code fence and restores masked mentions/commands before putting the text back into the composer.

## Files

```text
plugin.toml        Plugin manifest (id, contract, server-write capability)
init.js            Window half: composer pill, commands, prompt builder, model request
icons/*.svg        Custom icons (sparkles, check)
```

## License

MIT

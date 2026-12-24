# TTS Batch Studio

Free batch text-to-speech. Paste numbered paragraphs, get one MP3 per paragraph. Speech by [tts.ai](https://tts.ai).

**Live app:** https://tts-batch-studio-ry19xg.freebuff.site/

## How it works

Create multiple tts.ai accounts, then combine them. They all work together:

- each account's key generates a different paragraph at the same time
- long paragraphs are split into pieces so more keys can help
- if one key runs out, the others keep going

With just 10 tts.ai accounts it can generate 25,000 characters in under a minute.

## Why use it

- **Completely free**
- **Easy to set up.** Creating a tts.ai account and getting the API key takes a couple of minutes.
- **Safe.** Your keys are never written to the job files.
- One MP3 per paragraph, named `1.mp3`, `2.mp3`, `3.mp3` and so on
- Download everything as a `.zip`
- Jobs run on the server, so you can close the tab and come back for your files
- Built-in MCP server, so AI clients like Cursor can call it

## Quick start

1. Create tts.ai accounts and copy each API key from <https://tts.ai/account/>
2. Open the [live app](https://tts-batch-studio-ry19xg.freebuff.site/) and add your key(s)
3. Paste numbered text, for example:
   ```
   (1) This is the first paragraph.
   (2) This is the second paragraph.
   ```
4. Download your MP3s

## Use it from an MCP client

Connect an MCP client to:

```
https://tts-batch-studio-ry19xg.freebuff.site/mcp
```

Tools: `make_audio`, `get_job`, `get_audio`, `list_voices`, `cancel_job`.

Example config for clients that accept `url` and `headers` (such as Cursor):

```json
{
  "mcpServers": {
    "tts-batch-studio": {
      "url": "https://tts-batch-studio-ry19xg.freebuff.site/mcp",
      "headers": { "Authorization": "Bearer sk-YOUR_TTS_AI_KEY" }
    }
  }
}
```

For several keys, use the `x-tts-keys` header with a JSON list, or add `?keys=sk-...,sk-...` to the URL.

## Questions or ideas?

If you have any questions, or you know a way I can improve it, please [open an issue](https://github.com/Noir-dev101/tts-batch-studio/issues). Bug reports, feature requests and tips are all welcome.

## Note

The site sleeps after 5 minutes of no use. The first request wakes it up.

## License

MIT

Use at your own discretion.

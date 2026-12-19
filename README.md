# TTS Batch Studio

Free batch text-to-speech. Paste numbered paragraphs, get one MP3 per paragraph. Speech by [tts.ai](https://tts.ai).

**Live app:** https://tts-batch-studio-ry19xg.freebuff.site/

## Why it's fast

Each free tts.ai API key adds 15,000 characters. Add several keys and they work together:

- each key generates a different paragraph at the same time
- long paragraphs are split into pieces so more keys can help
- if one key runs out, the others keep going

In my tests, 10 keys generated about 25,000 characters in under a minute.

## Features

- Free to use
- One MP3 per paragraph, named `1.mp3`, `2.mp3`, `3.mp3` and so on
- Download everything as a `.zip`
- Jobs run on the server, so you can close the tab and come back for your files
- Built-in MCP server, so AI clients like Cursor can call it

## Quick start

1. Get API keys at <https://tts.ai/account/>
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

For several keys, use the `x-tts-keys` header with a JSON list, or add `?keys=sk-...,sk-...` to the URL. With no key, tts.ai's free daily limit applies.

## Notes

- **Your keys go to the app's server** so it can call tts.ai for you. Use keys you're comfortable sharing with it and keep them out of screenshots.
- The site sleeps after 5 minutes of no use. The first request wakes it up.
- **Check tts.ai's terms of service** before pooling keys from several accounts.

## License

MIT

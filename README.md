# Titanium

**English** | [中文](README.zh-CN.md)

Titanium is a Chrome / Edge sidebar extension for chatting with an AI next to any web page. When you send a message, it reads the current page and passes it to a model you configure: DeepSeek, a local Ollama / vLLM deployment, or any OpenAI-compatible endpoint. The API key is stored only in your browser.

![The AI searches Wikipedia, opens a section from the table of contents, and quotes it. Each step appears as an activity line.](docs/media/actions-en.gif)

Things to ask:

- "Put the stocks listed on this page into a table, and compare valuation with performance over the past year."
- "Fill in the application form on this page using the details from my previous message." (needs [page actions](#page-actions))
- "In this GitHub repository's Settings, update the description and turn Wiki off." (needs [page actions](#page-actions))

## Install

Requires Chrome 114+ or Edge 117+.

1. Clone this repository.
2. Open `chrome://extensions` (Edge: `edge://extensions`), turn on **Developer mode**, choose **Load unpacked**, and select the `extension/` directory.
3. Click the toolbar icon to open the sidebar.

## Configure the model

Click the gear icon, fill in **Model endpoints**, run **Test connection**, then save.

| | DeepSeek | Local or self-hosted |
|---|---|---|
| Endpoint (ends with `/v1`) | `https://api.deepseek.com/v1` | `http://localhost:11434/v1` |
| Model | `deepseek-flash` (V4.1-Flash) | `qwen3.8:27b` (Qwen3.8 27B) |
| Key | [DeepSeek platform](https://platform.deepseek.com) | Leave blank if no authentication is required |

- Use **Tab** or **Shift+Tab** to move through settings. Press **Esc** to close the drawer and discard unsaved changes. Language changes take effect immediately.
- **Multiple endpoints:** click **+** to add one. The one selected in the dropdown is in use.
- **Model supports vision:** turn on to use screenshots and attached images.
- **Context window:** enter the model's actual size, such as `128k`. Blank means 64k.
- **Backup:** uninstalling the extension clears its settings, so **Export settings** first. API keys in the exported file are plain text; the page-actions and debugger-channel switches are not exported.

## Usage

**Reading pages**

- The current page is read each time you send a message. The page chip at the top left shows what was captured.
- On long pages, the model searches and reads further sections by itself. Ratios, totals, and other calculations run as code in an isolated sandbox. Click a step to see its details.
- A quotation marked "From this page" has been checked against the original text. Click it to jump to the passage.

**Images and files**

Add them from the **+** menu, by dragging, or by pasting.

| | Supported | Limit per message |
|---|---|---|
| Images | Requires **Model supports vision** | 4 |
| Files | `.xlsx`, `.csv`, `.tsv`, `.docx`, `.txt`, `.md`, `.json` | 5, up to 15 MB each |

PDF, `.xls`, `.doc`, and encrypted files are not supported; convert them first. Very long file content is truncated.

**Conversations**

- **History:** stored on this machine, up to 50 conversations. The oldest are removed first when space runs out.
- **Export:** download or copy as Markdown. **Full context** includes the page snapshot and tool results; **Chat only** contains just the conversation.
- **Compact:** enter `/compact` to turn earlier turns into a summary, optionally with an instruction such as `/compact keep the financial figures`. Do this soon after the usage notice appears: once a request has failed for length, compaction fails too, and you need to start a new chat.

## Skills

A skill makes the model follow the requirements of a specific task. Choose **Attach a Skill** from the **+** menu. The extension also suggests one on matching finance sites.

- **Table to CSV:** extracts the full table as a downloadable `.csv`
- **Financial statements:** calculates ratios with their formulas, and separates page figures from derived ones
- **Market digest:** explains the market data on the page without making forecasts

## Page actions

Off by default. Once turned on in settings or the **+** menu, the model can click, type, select, scroll, navigate, and manage tabs. Every action appears in the conversation, and you can **Stop** at any time.

These actions ask for your approval first:

- High-risk operations such as transfers, payments, orders, approval submissions, deletions, and outbound sends
- Going to another site whose address you did not write in the chat
- Closing a tab the AI did not open

Detection is not complete: an unnamed icon button, for example, may be missed. See the [security policy](SECURITY.md). Keep page actions off when working with data where mistakes are unacceptable.

**Debugger channel:** a few sites ignore simulated clicks and typing. Turn this on in settings to send real input instead. Chrome shows "started debugging this browser" while actions run.

## Privacy and limits

- **Where data goes:** page content, images, and file content are sent only to the endpoint you configure.
- **Redaction:** phone numbers, national ID numbers, and bank card numbers in mainland China formats are masked before sending. Email addresses, screenshots, and attached images are not.
- **What cannot be read:** `chrome://` pages, the extension store, cross-origin frames, and text drawn on a canvas.

## Troubleshooting

| Symptom | What to do |
|---|---|
| `CRX_REQUIRED_PROOF_MISSING` | A self-packed `.crx` cannot be installed; load the `extension/` directory. To deploy across an organisation, use the enterprise policy `ExtensionInstallForcelist` or an unlisted store listing |
| The sidebar does not open | Confirm Chrome 114+ or Edge 117+ |
| Code updates have no effect | Click **Reload** on the extensions page. Settings are kept |
| 401 | Check the API key |
| 404 | Confirm that the endpoint ends with `/v1` |
| 413 | Attach fewer images. For a local deployment, raise the reverse proxy's body size limit, such as nginx `client_max_body_size` |
| Network failure | Confirm that the endpoint is reachable and the local service is running |
| A "degraded" notice appears | The model does not support tool calling or image input. Continue as is, or switch models |
| A reply is cut off | Reply "continue", or raise the output limit on the model server, such as `max_tokens` |
| "Tab switched" | Return to the original page, or ask again about the current one |
| The model read the page before it finished loading | Ask it to wait and look again |
| Clicks and typing have no effect | Turn on the debugger channel, or ask the model to list the elements again |
| An online spreadsheet, document, or chart reads as almost empty | Google Sheets, Feishu/Lark, Tencent Docs, and similar products draw content on a canvas. Export it as CSV and attach the file, paste copied cells into the input box, or turn on vision and ask for a screenshot |
| The sidebar crashes while running code | Upgrade to Chrome / Edge 124+. After reopening the sidebar, everything except the turn in progress is kept |

## Contributing

Read the [contributing guide](CONTRIBUTING.md) and [code of conduct](CODE_OF_CONDUCT.md) before opening a PR. Report vulnerabilities privately through the [Security tab](https://github.com/JialuXu/TitaniumSidebar/security/advisories/new).

[MIT](LICENSE) · Design by Xujl

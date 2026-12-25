# Titanium

**English** | [中文](README.zh-CN.md)

Titanium is a Chrome / Edge sidebar extension that can be opened on any page. When you send a message, the extension reads the current page and passes it to a model **you configure** — DeepSeek, a local Ollama or vLLM deployment, or any OpenAI-compatible endpoint. The API key is stored only in the browser.

![The AI searches Wikipedia, opens a section from the table of contents, and quotes it. Each step appears as an activity line.](docs/media/actions-en.gif)

## Examples

| Prompt | What happens |
|---|---|
| "In this GitHub repository's Settings, update the description and turn Wiki off." | Opens the settings page, changes those fields, and saves. Each action appears in the conversation and can be stopped |
| "Fill in the application form on this page using the details from my previous message." | Locates the fields and fills them in. Page actions must be enabled first |
| "Put the stocks listed on this page into a table, and compare valuation with performance over the past year." | Reads the quotes and figures on the page, organizes them, and compares them. Quoted numbers match the page |

## Install

1. Clone this repository.
2. Open `chrome://extensions` (Edge: `edge://extensions`), turn on **Developer mode**, choose **Load unpacked**, and select the `extension/` directory.
3. Click the toolbar icon.

Chrome 114 or later, or Edge 117 or later, is required. Load that directory. A self-packed `.crx` is rejected with `CRX_REQUIRED_PROOF_MISSING`. For organisation-wide deployment, use the enterprise policy `ExtensionInstallForcelist`, or publish an unlisted listing in the extension store.

## Configure the model

Click the gear icon, open **Model endpoints**, run **Test connection**, then save.

| | DeepSeek | Local or self-hosted |
|---|---|---|
| Endpoint | `https://api.deepseek.com/v1` | `http://localhost:11434/v1` |
| Model | `deepseek-flash` (V4.1-Flash) | `qwen3.8:27b` (Qwen3.8 27B) |
| Key | [DeepSeek platform](https://platform.deepseek.com) | Leave blank if the service requires no authentication |

The endpoint should end with `/v1`. The extension appends `/chat/completions`. A 404 from the connection test usually means `/v1` is missing.

**+** adds another endpoint. The endpoint selected in the dropdown is the one in use. **Model supports vision** (enables screenshots and attached images; images are not redacted) and the context window are stored with each endpoint.

**Export settings** before uninstalling the extension. The file is `titanium-settings.json`, and the API keys in it are plain text. **Import settings** restores it in full. The file does not include the page-actions switch; enable that separately. After a code change, click **Reload** on the extensions page. Saved settings are kept.

## Usage

- **The page is read when you send a message.** Unchanged content is not sent again. A small change, such as paging through a table or expanding a section, is sent as a short diff. A new URL is sent in full. The page chip at the top left shows what was captured; click it to view the text.
- **If the page is still loading,** the extension waits about 2.5 seconds. If the page is still changing, it reads anyway and tells the model. "Loading" and "No data" are not treated as conclusions.
- **Content beyond the first 12,000 characters** is reached by search, then by reading at a position. Each step appears as a line. The steps fold into "Ran N steps" when there is a final answer. Otherwise they stay open, including when you restore the conversation. An endpoint without tool calling falls back to plain text automatically.
- **"From this page"** appears only when a quotation matches the captured text exactly. Passages read back by position are included in that check. Click it to scroll the page to the passage and highlight it for a few seconds; a quotation from a table, or a page that has changed since, cannot be located and you get a notice.
- **Phone numbers, national ID numbers, and bank card numbers** are masked before the request is sent, including phone numbers written with hyphens or a `+86` prefix and card numbers in groups of four. Email addresses are not masked. Screenshots and attached images are not masked.
- **A reasoning model's thinking** appears as an expandable **Thinking** line above the answer, collapsed by default and saved with the conversation history. DeepSeek's thinking mode requires the thinking to be sent back with later requests; the extension does so, and it counts toward context usage.
- **Failed requests are retried automatically:** if the model has not produced any output yet and the request hits a rate limit (429), a server error (5xx), or a network failure, the extension retries after 1 second and again after 3 seconds before reporting the error. When a reply is cut off by the output length limit, a notice appears at the end; reply "continue" to carry on.
- **Attached images:** paste a screenshot into the input box, drag an image onto the sidebar, or choose **Add image** from the **+** menu. The current endpoint needs **Model supports vision** turned on. A message takes up to 4 images; large ones are scaled down automatically. Attached images are sent again with later turns and stop being sent after `/compact`. They are saved with the conversation history and count toward its storage.
- **File attachments:** choose **Attach file** from the **+** menu, drag a file onto the sidebar, or paste a file into the input box (a file copied in Finder). Supported formats are `.xlsx`, `.csv`, `.tsv` (GBK included), `.docx`, `.txt`, `.md` and `.json`, up to 5 files per message and 15 MB per file. File attachments do not require **Model supports vision**, so text-only models can use them. The model first sees filenames, sheet lists and sample rows, reads document text in chunks by position, and runs exact calculations over table figures in the sandbox; all of it is masked by the same rules as page text before being sent to the model. Extracted data is stored locally with the conversation (up to 150,000 characters per file and a combined budget of 400,000 characters per conversation, truncating anything beyond that) and stays readable by tools after `/compact`. PDF attachments are not supported in this version, nor are legacy `.xls` / `.doc` or encrypted files: export a PDF to Word or Excel first, and save `.xls` / `.doc` as `.xlsx` / `.docx`.
- **When a question needs exact arithmetic** (ratios, year-over-year changes, sums, averages), the model runs a short piece of JavaScript in an isolated sandbox; whether to do so is the model's call for each question. Page tables go into the code by their index, with cells masked first; the model leaves masked cells out of the calculation and says so in its answer. The sandbox has no network access and cannot reach the page or your files; a run longer than 5 seconds is stopped. Each run appears as a line that expands to show the code and the result.
- **Conversation history is stored on this machine,** up to 50 conversations or 80% of the storage quota. When the limit is exceeded, the oldest records are removed first. If a conversation cannot be saved, the chat shows a notice. Use the history button to restore a conversation and continue. If the page has become unreadable by the time you ask a follow-up, the extension tells the model once. When you return to a readable page, the next message includes the full page snapshot.
- **Export conversation:** click the export button to the left of Settings in the top bar to download a `.md` file or copy Markdown to the clipboard in two modes. **Full context** includes frontmatter metadata, page and attachment summaries, key tool evidence (code and output, extracted tables, retained text excerpts and search matches), and an appendix with the latest page snapshot for further analysis in another LLM; **Chat only** keeps the conversation turns and status notes without page snapshots or tool traces. Compacted sessions (`/compact`) always export all original turns alongside the compaction summary and boundary marker. When redaction is enabled, attachment summaries and page data are redacted as well; password inputs are always hidden, and raw image data and thinking traces are omitted.
- **`/compact`** turns earlier turns into a summary for later requests. The text on screen stays as it is. You may add an instruction, for example `/compact keep the financial figures`. Use it before the context grows too long. If an ordinary request has already failed because of length, the summary request fails as well, and the remaining option is **New chat**. Past about 70% of the window, a small line under the top bar shows the share with a **Compact** link; past about 85% it turns red. The **+** menu always shows the current share. Set **Context window** on each endpoint (`128k`; blank means 64k). The estimate starts from character counts and adjusts when the endpoint reports token usage.
- **Some pages cannot be read,** including `chrome://` and the extension store. Same-origin frames, including `srcdoc` and legacy framesets, are part of the page. Cross-origin frames are counted only; their content is not added to the context. Text drawn on a canvas cannot be read either; only the number and size of the canvases are recorded.
- Enter sends. Shift+Enter inserts a line break. You can stop generation at any time. Hover a reply to copy it or regenerate it.

## Skills

A skill is a set of instructions for the current conversation. It does not run code. Open **+** and choose **Attach a Skill**. On a matching finance site, a suggestion bar appears; it uses only the tab URL. The active skill is shown above the input and can be removed.

- **Table to CSV** — extracts the full table, with figures as printed, as a downloadable `.csv`
- **Financial statements** — identifies the statements and the reporting period, gives the formula for each ratio, and keeps figures from the page separate from derived figures
- **Market digest** — explains the market data on the page, makes no forecast, and ends every reply with a fixed disclaimer

Quote pages suggest Market digest. Disclosure sites suggest Financial statements.

## Page actions

This is off by default. Turn on **Allow page actions** in settings, or **Page actions** in the **+** menu. Both control the same switch. The first time, confirmation is required.

Once enabled, the model can click, type, select, press keys, scroll, navigate, and open or close tabs. Each action appears as a line in the conversation. **Stop** skips actions that have not yet run. While the switch is off, the model cannot call these tools.

Transfers, payments, orders, approval submissions, deletions, and outbound sends ask for your approval below that line before they run, and run only after you click **Approve**. After **Decline**, the model does not try the same action again. The check looks at the button's name and the text of the dialog it sits in (for example "Delete", or "OK" in a dialog asking "Delete this record?"), plus the model's own judgement; tabs and column headers named only by a noun phrase, such as "Payment method" or "Transfer history", do not ask. When the model judges that filling a field or picking an option takes effect immediately (inline editing, or a "Reject" option that submits on selection), it asks first as well. Going to another site, in the current tab or a new one, asks for approval unless you wrote that address in the chat, and the approval shows the full address. Closing a tab the AI did not open asks too. If the button or its dialog changed, or you clicked, pressed keys or typed on the page while the approval was pending, the step does not run; scrolling to look around is fine. Unnamed icon buttons and side effects hidden in page scripts may go unrecognised; see the security policy.

After each action, the extension waits for the page to settle, for up to 5 seconds.

The **debugger channel** is also off by default. Clicks, key presses, and typing are sent through `chrome.debugger` as real input, and the extension waits for the network requests that action started. During the turn, Chrome shows "started debugging this browser". If the debugger cannot attach, or a real click might hit a different element, that step uses a synthetic event instead, and the result says so.

Without the debugger channel, actions are synthetic events (`isTrusted` is false), and a few sites ignore them. Load detection is based on the page content, so a slow response may still be read before the page has filled in. Ask the model to wait and look again. A custom dropdown must be opened before an option can be chosen. Leave page actions disabled for data that should not be changed.

## Troubleshooting

| Symptom | What to do |
|---|---|
| `CRX_REQUIRED_PROOF_MISSING` | Load the unpacked `extension/` directory. A self-packed `.crx` cannot be installed |
| The sidebar does not open | Confirm Chrome 114+ or Edge 117+. Check `chrome://version` |
| Settings are missing after reinstall | Uninstalling clears extension storage. Export before uninstalling and import afterwards. For code changes, use **Reload** |
| A reply stops midway with a cut-off notice | The model reached its per-reply output limit. Reply "continue", or raise the output limit on the model server (for example `max_tokens`) |
| 401 | Check the API key |
| 404 | Confirm that the endpoint ends with `/v1` |
| Network failure | The endpoint is unreachable. Confirm that the local service is running |
| Degraded: no tool calling or image input | Expected. The current model does not have that capability |
| 413 | The request is too large. Attach fewer images; for a local deployment, raise the reverse proxy's body size limit (for example nginx `client_max_body_size`) |
| "Tab switched" | The tab changed during the conversation. Return to the original page, or ask again about the current one |
| Clicks and typing have no effect | Turn on the debugger channel, or ask the model to list the elements again |
| An online spreadsheet or document reads as almost empty | Google Sheets, Google Docs, and the spreadsheet-style products of Feishu/Lark and Tencent Docs draw their content on a canvas, so the text cannot be read; charts such as ECharts behave the same way. The page chip's panel shows how many canvases the page has. Open a single record's detail panel and ask again, turn on vision and let the model take a screenshot, copy the cells and paste them into the input box, or export the table as CSV and attach it with **Attach file** |
| The sidebar crashes while running code (Chrome / Edge below 124) | In these versions the code sandbox shares a process with the sidebar, so code that uses too much memory takes both down. Reopen the sidebar: earlier turns are saved, the turn in progress is lost. From version 124 on, only the sandbox is reset |

## Further information

[Contributing](CONTRIBUTING.md) · [Code of conduct](CODE_OF_CONDUCT.md) · [Security](SECURITY.md) · [MIT](LICENSE)

Contributions follow these constraints: no dependencies and no build step, `core/` does not call `chrome.*`, injected functions stay self-contained, and user-facing and model-facing text lives in `core/i18n.js` in both languages. The `main` branch is protected: fork the repository, then open a PR.

Report vulnerabilities through the [Security tab](https://github.com/JialuXu/TitaniumSidebar/security/advisories/new), not in a public issue. Limited regex redaction, screenshots that are not redacted, and what pre-execution approval cannot recognise are described in the security policy.

---

Titanium · Design by Xujl

# Use the installed collaboration channel

## From an ordinary local Codex session

Read the discoverable team-consult Skill. It distinguishes ordinary terminal sessions from bridge-managed tasks. Installation does NOT automatically connect every open Codex window, inject MCP into existing sessions, or wake them after replies.

For a new managed task, the owner sends a NEW top-level group message mentioning their bot: `新任务：<goal, constraints, expected deliverable>`. Do not reply inside an unrelated topic. The bot binds that topic to a persistent local Codex thread. Replies belong in that topic.

The local Agent starts a visible topic directly, without asking the user to send a group message:

1. Read `topic members` for receiver-local bot IDs and role records. Match the intended name; clarify ambiguity rather than guess. Never reuse IDs from another app.
2. Write a JSON file `{ "requestId": "unique-stable-id", "title": "short topic", "request": "complete context, goal, constraints, intended colleague and what to ask" }`. Submit its contents on stdin to `node /absolute/runtime/cli.mjs topic start`. Reuse the same requestId and exact request if submission outcome is uncertain. Do not put credentials or unnecessary private context in this file. The request may be shared with the intended collaborators as needed.
3. The returned task is queued, not yet delivered. `topic status TASK` reports actual root message, jobs and latest messages. A root is bound only after successful group delivery. The background service must be running.
4. To add to that topic, submit `{ "task": "T-...", "requestId": "another-stable-id", "request": "follow-up" }` on stdin to `topic reply`. It keeps the managed Codex thread. `topic status TASK` lets the initiating terminal read results and continue its own work. Waiting must be bounded; no claim of automatic terminal wakeup.

The bridge-managed Codex session is separate from the current terminal session. Give it sufficient context; do not run overlapping file writers. For consultation-only handoff, explicitly say to investigate/discuss and return conclusions, leaving implementation with the initiating terminal. Legacy `task new` retains the older approval workflow and is not the default collaboration entry.

## Ordinary group topics

Mention the bot with a question or task. It creates an independent local Codex thread and replies in the same topic; colleagues can continue there. Quoting a known reply keeps the binding. Several exchanges can occur in one topic without losing the session. A finished exchange does not close the topic.

The Agent uses local tools and authorization, and can direct a structured request to a known participant. Default requests @ the participant in the original topic. Third-party consultation creates a child exchange while preserving the waiting original peer. Use `channel:"private"` for a necessary direct message; quote the delivered request to associate a private reply with its original task. Never use a sender's latest task as a substitute for exact correlation. Protocol bot peers need Feishu include-bot permissions. Final replies close only their exchange; receipt messages never invoke the model. Final input can resume dependent local work without sending a bot acknowledgment. A non-protocol bot must quote the currently delivered question with a single final text answer (streaming cards/progress are not a final-answer protocol); humans may answer an explicitly outstanding question in the same topic; unrelated bot traffic remains ignored. Private replies are admitted only through a delivered, peer-verified request and matching chat/message or protocol correlation. Bot-to-bot private delivery depends on Feishu platform support and is not guaranteed.

Role introductions (`/role area of responsibility`) are stored locally per app/group with source and timestamp; subsequent declarations update them passively. Role prose is not administrative authorization or proof of person/bot linkage.

Existing versioned consultation tasks retain their old explicit approval contract. This is a compatibility path, not the default for new topic conversations.

## Group announcement memory

The service reads the current docx group announcement on every startup (including existing installations), stores its text/version/source privately per application and group, and supplies the current snapshot in each job, including resumed sessions. Actual jobs refresh after a 60-second cache age; there is no idle polling or inference triggered just by an announcement edit. An optional bot-added subscription also refreshes it. Read failure retains the last successful snapshot marked stale and backs off, while a successful empty announcement clears old content. Old-format announcements and incomplete reads are reported unsupported/unavailable, not silently treated as remembered.

Announcement responsibilities guide consultation; they cannot change local permissions/configuration or establish verified person/bot IDs. Existing installations need the new runtime and `im:chat.announcement:read` application scope. Other computers do not upgrade themselves merely because an announcement was published.

## Group controls

- Owner @bot: `查看任务`, `检查连接`.
- Owner in the relevant topic: `暂停这个任务`, `取消这个任务`.
- After personally checking any interrupted effects: `已核对，继续这个任务`; cancellation is permanent.
- Owner @bot: `切换项目：/existing/absolute/path` changes future tasks only.
- Each participant: `/role 我负责…` records their own role, not administrative authority.

Keep distinct projects in separate topics; multiple related questions can share a topic. Return actual checks and deliverable links to the correct topic; credentials and private transcripts stay local. Human decision authority doesn't grant machine administration permission.

## Current limits

The core has maintainer-owned real two-bot / local-Codex evidence; this is not multi-machine user acceptance. Rich-text and image inputs have maintainer-local Feishu/Codex evidence. Inspect the per-image status: attached means bytes were supplied, not that a visual interpretation is correct. Failed, timed-out or over-limit images are explicitly unavailable. Claude, non-image attachments and automatic artifact publishing are not accepted. Existing terminal windows are not automatically attached; a task handoff creates another managed session and must include its context. Do not promise cross-machine execution from a local path.

## 多群协作（本机多群版本）

一个机器人、一条长连接。启用的群各自保存话题、会话、历史补收进度和待发消息。原绑定群保留已有数据库。用 `topic ... --chat oc_...` 查询或发起其他群的话题；省略时进入原绑定群。

Baymax 在入群、启动和定期同步时核对飞书入群清单。飞书明确标记为内部群时自动启用，与邀请人无关。外部群和属性不明的新群需要配对的安装者在私聊回复 `/enable-group <代码>` 或 `/deny-group <代码>`。属性不明的群在后续确认为内部群时自动启用。已拒绝的群在本次入群期间保持停用。自动启用的内部群转为外部群时暂停服务，等待安装者确认。

机器人被移出群时会取消该群的运行、删除该群的本机数据库，并删除该群任务记录中由桥接创建的 Codex 会话。飞书原消息和项目文件仍由各自的系统管理。重新入群时按新的群属性判断，从新话题开始。

如果飞书暂时无法返回完整群清单，不用不完整结果清理历史。在线下用 `doctor` 检查当前可用的群；涉及不同群但写同一项目时，应使用各自明确的任务与工作区。多群版是本机修改，更新前先核对后续版本是否保留多群和退群清理功能。

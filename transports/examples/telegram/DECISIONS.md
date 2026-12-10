# Telegram connector — decisions

## 1.1.0 — chat contract 0.3

- Declares `contract_type: chat`, `contract_version: "0.3"`, `forward_mark: marked`.
- **Typings check:** this connector speaks the Bot API over plain HTTP and installs no Telegram library, so there are no installed typings to read. The field names come from the Bot API reference (Bot API 7.0+, `Message.forward_origin`, a `MessageOrigin` of type `user`, `hidden_user`, `chat` or `channel`; `user` carries `sender_user`). Not verified against a live bot in this change; the logic is covered by `src/inbound-marks.test.ts`.
- **Forward:** `forwarded: true` is set only when `forward_origin` is present. A `user` origin whose `sender_user.id` is the sender himself is a forward of his own words and is not marked. `hidden_user`, `chat` and `channel` origins are always marked. Telegram's older `forward_from` fields are not read (replaced by `forward_origin` in Bot API 7.0).
- **File names:** a document's name travels only in the media handle's `caption`; the degrade path writes `[document]`, never the name. Unchanged, already compliant.
- **Voice:** `ptt: true` only on `message.voice` (Telegram's own voice-message type). `audio` (music file) and `video_note` are not marked. Unchanged, already compliant.
- **Group mark:** `groupId` is the chat id for any chat whose `type` is not `private` (group, supergroup, channel); also on reaction and edit events. Private chats set none.

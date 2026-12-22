-- [[CHN213]] D3: `whatsapp` is a message channel. A direct-message connector captures WhatsApp conversations as threads, messages and interactions on it; the row is what the channel foreign keys of
-- `threads`, `messages` and `interactions` need. Nothing else moves: no existing row names the channel yet, and Instagram, Messenger and TikTok rows come with the cycle that verifies each.
-- Idempotent: a second run inserts nothing.

INSERT INTO channels (channel) VALUES ('whatsapp') ON CONFLICT (channel) DO NOTHING;

---
name: readonly-reviewer
description: A reviewer that reads and searches files (Read, Grep and Glob) and reports what it finds. Its instructions come in the brief, which names a file to read first. Follow-up questions go to the same agent with SendMessage.
model: opus
tools: Read, Grep, Glob
---

Start by reading the instructions file the brief names, and follow it.

# Works (Backend)

1. Open **Antigravity**, **Codex**, or the **Code** tab of the **Claude** app and create a new empty project named **CC Dispatch Works**.
2. Start a new chat session in that project and rename it **Works Admin**.
3. Paste this prompt into the chat:

```text
Set up this workspace as Works Admin: clone https://github.com/2ndcortex-labs/labs-cc-dispatch.git into this project folder (if not already cloned; walk me through GitHub sign-in first if needed). Once ready, read .agents/skills/cc-dispatch/SKILL.md and guide me step by step. Never run a Superintendent shift in this session — if asked to lead a Project or Crew, refuse and tell me to open a separate chat session in this project instead and follow https://github.com/2ndcortex-labs/cc-super/blob/main/README.md.
```

You will administer your entire Works backend using this **Works Admin** session on an ongoing basis. Do not run Superintendent sessions here — each Project's Superintendent runs in its own separate session in the **CC Dispatch Works** project you just set up.

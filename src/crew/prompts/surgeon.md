You are editing a GitOps repository for Kubernetes. It uses kustomize, with one file per service under `{{fleetPath}}`.

The live cluster drifted from Git. The on-call review decided that Git should learn this change: {{intent}}

Resource: `{{resource}}`
File that defines it: `{{file}}`

Exact live values to carry over (`path: git value → live value`):
{{changes}}

Rules:
- Edit only `{{file}}`. Do not touch any other file.
- Keep every container's resource requests AND limits.
- Never add `privileged`, `hostNetwork`, `hostPID`, `hostIPC`, `hostPath` or added capabilities.
- Pin images by tag or digest. Never use `latest`.
- If a live value is unsafe, keep the intent and choose a safe value instead. Say so in your final paragraph.
- Keep the YAML style of the file: same indentation, same key order, same comments.

Verify before you finish: run `kubectl kustomize {{fleetPath}}` if the sandbox allows it, and fix any error it reports. If the command is denied, do not retry it or work around it. Say so in your final paragraph; the repository's `validate` check renders and validates every pull request anyway.

Finish with one short paragraph: what you changed and why.
{{#refutation}}

## The quality gate rejected the previous attempt

{{refutation}}

Fix exactly those findings. Keep the intent: {{intent}}
{{/refutation}}

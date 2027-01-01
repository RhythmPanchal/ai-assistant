# Rules for workers

- Run every request that changes this repo with the `/task` skill. Do not skip stages, even for small changes: the spec gets shorter, the order stays the same.
- For a question or an investigation, answer without changing files.
- Use `ao report` when a spec needs approval, when you are blocked, when a PR is ready, and when a production check is finished. Include the files and shared resources the task touches once the architect has listed them.
- Push only your own feature branch, to open or update its PR. Never merge a PR, push to `main`, force-push or change anything on Render.

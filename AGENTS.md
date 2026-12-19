# Development workflow

- This repository does not use pull requests. Integrate changes directly into `main`.
- Run the relevant tests, build, and other checks locally as you develop. Fix failures and verify the final changes before pushing.
- Commit only the changes for the task. Fetch the latest `origin/main` and integrate your work by rebasing or merging. Resolve any conflicts and rerun affected checks.
- Push the validated result directly to `main` with a normal fast-forward push. If `main` has advanced, integrate the new changes and validate again before retrying.

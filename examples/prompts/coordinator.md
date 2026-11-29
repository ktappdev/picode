# Example coordinator override

<!-- Copy to .picode/prompts/coordinator.md and adapt these project-specific rules.
     Without frontmatter, they extend the bundled coordinator prompt. -->

- Before opening or updating a pull request, inspect the branch's diff against its base and include what was verified in the PR description.
- Keep direct and delegated work on the current branch unless the operator requests a new branch. Never have two agents editing the same files at once.
- When delegating a change to public APIs, include the compatibility requirements in the worker's brief and review the diff before reporting completion.

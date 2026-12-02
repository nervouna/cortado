# Contributing to Cortado

For a bug report, include the tool name, the URL form, the observed result, and the expected result. Use a public example or a synthetic post ID when reporting URL or rendering issues. Keep owner passwords, OAuth codes and tokens, X credentials, and private content out of issues and pull requests.

For a code change, create a branch, keep the change focused, and add a regression fixture if the existing tests do not cover the case. Use synthetic X responses in tests so that contributors can run them without an X account or API credits.

```sh
npm ci
npm run check
```

In your pull request, describe the user-visible change and the checks you ran. For changes to upstream fields, billing, or client authentication, include the official source that describes the behavior.

# Contributing

## Report a problem

Open an issue with the version, your system, what you asked Claude to do and the message you got. Never include keys, tokens or sign-in files.

If you found a security problem, use **Security > Report a vulnerability** when it is available. Otherwise open an issue that only says you have one to report, without the details.

## Change the code

1. Use Node 20 or later. There is nothing to install.
2. Make one change per pull request, on its own branch.
3. Add or update a test, and run `npm test`. The tests use made-up answers and never contact a real account. On Windows they also briefly add and remove a test task in Task Scheduler.
4. Add a line under **Unreleased** in `CHANGELOG.md` if people using the extension will notice the change.

Please open an issue before adding a dependency or a new permission.

## Release a version

1. Choose the number: the last part for fixes, the middle part for new features, the first part when something people rely on changes.
2. Set it in `manifest.json`, `package.json` and `server/mcp.js`. A test checks that they match.
3. Move the **Unreleased** lines in `CHANGELOG.md` under the new number.
4. Merge once the tests pass, run `npm run pack`, and publish a GitHub release tagged `v` plus the number with the `.mcpb` file attached.

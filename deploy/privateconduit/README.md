# PrivateConduit release process

Production is the existing Tailnet app on HTTPS port 8444. Testing uses port 8457 and installs as **PrivateConduit Test**. The Testing badge includes the running Git commit. Both apps are private to the Tailnet. In PIN mode each app handles its own session cookie. In Tailnet-only mode the apps open directly and any device allowed to reach the ports can use them. They have separate cookies, relay state, Chat histories, push subscriptions, and OpenCode runtimes. Testing uses the existing NodeCode account through separate Code and Chat runtimes. Production retains its existing state and integrations.

## Work and verify

1. Open the **PrivateConduit-Testing** project in PrivateConduit. Its checkout is `~/Projects/PrivateConduit-Testing` and its GitHub branch is `testing`.
2. Edit, review, commit, and run `git push origin testing` from that project. Use the production app to work on the testing project so restarting Testing leaves your control session open.
3. Run `privateconduit-release test <commit>` on the desktop or in the testing project's terminal in the production app. This builds from the pushed Git commit in a separate release directory, runs the type checks, lint, and unit tests, and reloads Testing after a successful build. The command checks the running commit, loopback binding, and expected access mode.
4. Review the Testing app and confirm the badge matches the commit. When you approve it, run `privateconduit-release promote <commit>`. The command verifies that the exact commit is running on Testing and still matches GitHub `testing`. It switches Production to the prebuilt release, checks it, then fast-forwards GitHub `main`. The existing production state remains in place. The production and testing artifacts are built together and differ in channel identity.

The promotion command is the approval step. Production should only be updated through this command. For a bad release, run `privateconduit-release rollback`. It restores the last production artifact locally and preserves Git history. Follow it with a forward fix on `testing`. Use `privateconduit-release status` to see both running release pointers.

## Host layout

- Release artifacts and verification logs live under `~/.local/share/privateconduit/releases`.
- Testing relay state lives under `~/.local/state/privateconduit-testing`. The test Code runtime has its own XDG directories under that state path.
- Production uses the existing `conduit-iphone-preview.service` with the `production.conf` drop-in. Testing uses the three user units in this directory.
- Install `release.sh` as `~/.local/bin/privateconduit-release`. Install the service files in `~/.config/systemd/user/` and reload systemd. Create protected environment files under `~/.config/privateconduit/`. Testing requires the relay on 2646, Code on 4097, Chat on 4198, and `CONDUIT_DEPLOYMENT_CHANNEL=testing`.
- Configure Tailscale Serve HTTPS 8457 to forward only to loopback 2646. Keep the existing production forward.


## Tailnet-only access

This desktop uses Tailnet-only access. The release helper reads `~/.config/privateconduit/access-mode` and expects `tailnet` or `pin` (the default). A separate systemd drop-in on each relay unsets `CONDUIT_PIN_HASH` for Tailnet-only mode. The original protected environment files retain the PIN configuration. To restore PIN mode, remove the two `80-tailnet-only.conf` drop-ins, set the access-mode file to `pin`, reload systemd, and restart both relays. Keep both listeners on loopback and both Tailscale Serve routes private.

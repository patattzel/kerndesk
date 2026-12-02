# KernDesk contributor instructions

- Keep KernDesk independent. Treat Kernbox and Unkernel checkouts as read-only
  references. Record source revisions and preserve licenses when adapting code.
- Keep Unkernel in the client browser as the guest boundary. CPU and graphics
  run on the client via WebAssembly + WebGL2 (opt-in WebGPU), while the
  Cloudron server stays lightweight and handles OIDC SSO, per-account disk
  storage, atomic staged sync, Cloudron backups, and the SSRF-safe Wisp relay.
- Use the verified OIDC issuer and subject for managed disk ownership.
  Keep one writer per disk and coordinate backup with the active writer.
  Preserve the browser-local disk mode for development.
- Use TypeScript with Node 24 and Vite. Keep distro URLs, storage identifiers
  and guest startup scripts in the distro profile.
- Run `npm ci`, `npm run typecheck`, `npm test` and `npm run build` before
  proposing a change. For runtime changes fetch the pinned image and run
  `npm run test:browser`.
- Update compatibility notes with observed logs and the browser, guest
  package versions, rendering backend and test date. Record partial results
  as such.
- Bump the Unkernel npm dependency and distro asset pin together. Keep
  previously deployed distro images available to running clients during
  upgrades. Never publish a Cloudron version that points to an unbuilt image.

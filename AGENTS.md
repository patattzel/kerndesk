# KernDesk contributor instructions

- Keep KernDesk independent. Treat Kernbox and Unkernel checkouts as read-only
  references. Record source revisions and preserve licenses when adapting code.
- Keep Unkernel as the guest boundary in both execution modes. Browser mode
  runs CPU and graphics on the client. Cloudron mode runs the VM in a Node
  worker and serves only that user's frames and input.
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

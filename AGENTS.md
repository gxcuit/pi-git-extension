# Pi Extension Development Rules

## 1. Sources of Truth

Before implementing or modifying any Pi extension:

- Determine the installed Pi version using `pi --version`.
- Read the official documentation and examples corresponding to that version.
- Inspect the installed TypeScript declarations when API signatures or event contracts are unclear.
- Use community skills as supplementary guidance, not as authoritative API specifications.

Official references:

- https://docs.pi.dev/latest/extensions
- https://docs.pi.dev/latest/packages
- https://docs.pi.dev/latest/tui
- https://github.com/earendil-works/pi/tree/main/packages/coding-agent/examples/extensions

## 2. API Compliance

- Use documented public Extension APIs.
- Do not invent API methods, event names, parameters, or return values.
- Do not depend on private internal modules without explicit approval.
- Verify compatibility with the target Pi version.
- Follow the official dependency and package manifest requirements.

## 3. Runtime and Lifecycle

- Handle extension lifecycle and session restoration correctly.
- Avoid blocking the agent event loop.
- Handle cancellation, exceptions, and timeouts.
- Avoid resource leaks and duplicate event registrations.
- Handle interactive, print, and RPC modes appropriately if supported.
- Use documented file mutation coordination mechanisms when necessary.

## 4. Security

- Request user confirmation before sensitive operations.
- Do not expose credentials in logs or model context.
- Validate external inputs.
- Avoid destructive operations by default.
- Do not treat extension-level checks as an operating-system security boundary.

## 5. Verification

Before declaring implementation complete:

- Run TypeScript type checking.
- Run relevant unit tests.
- Test loading the extension with `pi -e`.
- Verify registered commands, tools, and event handlers.
- Test failure handling and cancellation.
- Check package structure and dependencies.
- Report any unverified functionality or compatibility limitations.

Do not claim that an extension is compliant or working unless the relevant checks have been performed.

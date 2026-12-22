// A made-up accounts plug-in: the logins of the claude-accounts source, with no accounts program.
import { calls } from "./record.mjs";

export const accounts = async () => (calls.push(["accounts"]), [{ number: 7, email: "seven@example.com", organizationUuid: "org-made-up", accessToken: "tkn", expiresAt: Date.UTC(2031, 0, 1) }]);

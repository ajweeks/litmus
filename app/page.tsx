import { App } from "@/components/App";
import { accessConfig } from "@/lib/access";

// Rendered per request so the sign-out link follows the server's current access settings.
export const dynamic = "force-dynamic";

export default function Page() {
  return <App signedIn={accessConfig().gated} />;
}

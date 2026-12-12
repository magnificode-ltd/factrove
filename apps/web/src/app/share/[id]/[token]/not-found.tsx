import { MISSING_MESSAGE } from "@/share/load-public-artifact";
import { PublicShareScreen } from "@/share/public-share-screen";

export default function ShareNotFound() {
  return <PublicShareScreen state={{ status: "missing", message: MISSING_MESSAGE }} />;
}

declare module "parseurl" {
  import type { IncomingMessage } from "node:http";

  type ParsedUrl = { pathname: string | null };

  function parseurl(request: IncomingMessage): ParsedUrl | undefined;

  namespace parseurl {
    function original(request: IncomingMessage): ParsedUrl | undefined;
  }

  export default parseurl;
}

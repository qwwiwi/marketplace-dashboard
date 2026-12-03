// The CLI as this installation serves it: name and addresses go into the three constants at its top.
import { CLI_SOURCE } from './cli-source.ts';

export interface CliInstallation {
  /** Name of brand.json. */
  name: string;
  /** Origin of the cabinet. */
  web: string;
  /** Public MCP endpoint. */
  mcp: string;
}

export function cliFile(o: CliInstallation): string {
  let text = CLI_SOURCE;
  for (const [constant, value] of [['BRAND_NAME', o.name], ['DEFAULT_URL', o.web], ['DEFAULT_MCP_URL', o.mcp]] as const) {
    const line = new RegExp(`^export const ${constant} = '[^'\\n]*';$`, 'm');
    if (!line.test(text)) throw new Error(`${constant} not found in the CLI`);
    text = text.replace(line, () => `export const ${constant} = ${JSON.stringify(value)};`);
  }
  return text;
}

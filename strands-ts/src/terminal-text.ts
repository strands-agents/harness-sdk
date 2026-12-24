// Every C0 control except tab and newline, plus DEL and C1. Without ESC and C1 no escape sequence can run.
// eslint-disable-next-line no-control-regex -- matching control characters is the point.
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g

/**
 * Removes control characters from text before it is written to a terminal, so it cannot carry escape sequences.
 *
 * Newlines and tabs are kept. The printable payload of a removed sequence stays visible.
 *
 * @param text - Text that may come from an untrusted source such as a model provider or MCP server
 * @returns The text without control characters
 * @internal
 */
export const sanitizeTerminalText = (text: string): string => text.replace(CONTROL_CHARACTERS, '')

/**
 * Sanitizes text for a single-line label such as a tool name, so it cannot add lines to terminal output.
 *
 * @param text - Text that may come from an untrusted source such as a model provider or MCP server
 * @returns The sanitized text with newlines and tabs replaced by spaces
 * @internal
 */
export const sanitizeTerminalLabel = (text: string): string => sanitizeTerminalText(text).replace(/[\n\t]/g, ' ')

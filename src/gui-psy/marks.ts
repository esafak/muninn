/**
 * Provider marks/icons for the Psychoscript GUI, keyed by provider id with
 * the repo host as fallback (lexicon registry) — the GUI never hardcodes one
 * product. Mark glyphs are the plugin's own `gui/icons/*.svg` files; pill
 * icons are host icon names. Mirrors the old `src/gui/marks.tsx` registry.
 */
import { githubLexicon } from "../providers/github/lexicon"

/** Providers Muninn knows marks and icons for. Registry-validated on lookup. */
type KnownProvider = "github"

const marks: Record<KnownProvider, string> = { github: "mn-mark" }

const pillIcons: Record<KnownProvider, string> = { github: "github" }

const lexicons = [githubLexicon]

const providerByHost = (host: string | undefined | null): KnownProvider | undefined =>
  host ? (lexicons.find((lexicon) => lexicon.host === host)?.provider as KnownProvider | undefined) : undefined

/** The product glyph icon name for a provider id, or for a repository host. */
export const markIcon = (provider?: string | null, host?: string | null): string => {
  const resolved = provider ?? providerByHost(host)
  return resolved && resolved in marks ? marks[resolved as KnownProvider] : "mn-mark"
}

/** The app icon name for pills. */
export const pillIcon = (provider?: string | null): string =>
  provider && provider in pillIcons ? pillIcons[provider as KnownProvider] : "globe"

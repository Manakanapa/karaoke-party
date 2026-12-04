// Turn a playback-test result into a reason and an action (plan section 7.4).
'use strict';

const COULDNT_TEST = "Added! We couldn't test it, but it'll probably work.";

/**
 * @param {"ok"|"error"|"timeout"} result
 * @param {number|string|null} code  YouTube error code
 * @param {number|null} oembedStatus HTTP status from the oEmbed lookup (null = lookup failed)
 * @returns {{
 *   action: "ok"|"remove"|"retry"|"unchecked",
 *   reason: string,        // checkReason, shown on admin + logs
 *   short: string,         // for the TV banner: "Skipped <title>: <short>"
 *   headline?: string,     // guest card, bold part
 *   detail?: string,       // guest card, rest of the sentence
 *   showSearch?: boolean,  // show "Find a karaoke version"
 *   warning?: string,      // guest message when kept as unchecked
 *   setupError?: boolean,  // Error 153: our setup is broken
 *   retryDelayMs?: number,
 * }}
 */
function classify(result, code, oembedStatus) {
  if (result === 'ok') return { action: 'ok', reason: 'Tested OK', short: 'tested OK' };
  if (result === 'timeout') {
    return { action: 'retry', retryDelayMs: 2000, reason: 'No response in 15 s', short: "it didn't start playing", warning: COULDNT_TEST };
  }
  const n = Number(code);
  if (n === 150 || n === 101) {
    if (oembedStatus === 401 || oembedStatus === 403) {
      return {
        action: 'remove', reason: 'Embedding turned off by uploader', short: 'the uploader turned off playing outside YouTube',
        headline: 'The uploader has turned off playing outside YouTube.', detail: 'Try another version!', showSearch: true,
      };
    }
    return {
      action: 'remove', reason: 'Copyright block (likely)', short: 'blocked for copyright (likely)',
      headline: 'Blocked for copyright (likely).',
      detail: "The music label won't let this one play outside YouTube. Try another karaoke version!",
      showSearch: true,
    };
  }
  if (n === 100) {
    return {
      action: 'remove', reason: 'Removed or private', short: 'removed or private',
      headline: 'This video has been removed or made private.', detail: '', showSearch: true,
    };
  }
  if (n === 2) {
    return {
      action: 'remove', reason: 'Invalid video ID', short: "the link doesn't work",
      headline: "That link doesn't work.", detail: "Try copying it again from YouTube's Share button.", showSearch: false,
    };
  }
  if (n === 153) {
    return {
      action: 'unchecked', reason: 'Setup problem (153, Referer)', short: 'YouTube setup error (153)',
      warning: "Added! We couldn't test it yet.", setupError: true,
    };
  }
  if (n === 5) {
    return { action: 'retry', retryDelayMs: 5000, reason: 'Player glitch (5)', short: 'player glitch (5)', warning: COULDNT_TEST };
  }
  return { action: 'unchecked', reason: `Unknown error ${code}`, short: `YouTube error ${code}`, warning: COULDNT_TEST };
}

/** Title → search words for "Find a karaoke version". */
function searchTitle(title) {
  return String(title || '')
    .replace(/\b(karaoke|instrumental|lower key|higher key|backing track|with lyrics|lyrics|version|official (music )?video|official audio|hd|4k)\b/gi, ' ')
    .replace(/[([{]\s*[)\]}]/g, ' ')
    .replace(/\s*[-|–—:]\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

module.exports = { classify, searchTitle, COULDNT_TEST };

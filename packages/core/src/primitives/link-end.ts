/**
 * Punctuation a bare link never contains, as the inside of a regex character class: CJK marks and
 * the typographic quotes and guillemets that wrap a link. CJK text puts no space after a link, so
 * these end it. Ideographs, kana and hangul stay in the link: Wikipedia paths use them.
 */
export const LINK_END_PUNCTUATION = "、。〈-】（）！，：；？‘“”«»";

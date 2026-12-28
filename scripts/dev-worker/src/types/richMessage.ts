/**
 * The part of the Bot API's rich messages the bot sends (https://core.telegram.org/bots/api#inputrichmessage): RichText
 * and InputRichBlock by their documented `type`.
 */
export type RichText = string | { type: 'bold' | 'italic' | 'code'; text: RichText } | RichText[];

export interface RichParagraph {
  type: 'paragraph';
  text: RichText;
}

export interface RichPreformatted {
  type: 'pre';
  text: RichText;
  language?: string;
}

/** A collapsed block: the summary is always shown, a tap opens the rest. */
export interface RichDetails {
  type: 'details';
  summary: RichText;
  blocks: RichBlock[];
}

export type RichBlock = RichParagraph | RichPreformatted | RichDetails;

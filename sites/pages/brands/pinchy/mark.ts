/**
 * Pinchy's mark: a small crab, claws up. Filled shapes (shell, claws, eyes) plus round-capped strokes (arms, stalks,
 * legs), all in one colour so it works as `currentColor` in the header and as a single fill in the badge icons.
 */
export const PINCHY_MARK_VIEWBOX = "0 0 32 32";

/** Shell, eyes and pincers. */
export const PINCHY_MARK_FILL =
  "M16 13.2c4.97 0 9 2.6 9 6.3 0 3.4-4.03 5.6-9 5.6s-9-2.2-9-5.6c0-3.7 4.03-6.3 9-6.3Z" +
  "M12.6 8a1.75 1.75 0 1 1 0 3.5 1.75 1.75 0 0 1 0-3.5Z" +
  "M19.4 8a1.75 1.75 0 1 1 0 3.5 1.75 1.75 0 0 1 0-3.5Z" +
  "M5.6 10.4 8.2 6.3A3.6 3.6 0 1 1 4.6 5.2Z" +
  "M26.4 10.4 23.8 6.3A3.6 3.6 0 1 0 27.4 5.2Z";

/** Arms, eye stalks and legs, drawn as strokes. */
export const PINCHY_MARK_STROKES =
  "M9 15.6 6.4 11.2M23 15.6l2.6-4.4M13.6 13.6l-.7-2.6M18.4 13.6l.7-2.6" +
  "M7.6 19.6 4.2 20.8M8 22.2l-3.2 2.4M9.8 24.1l-2 3M24.4 19.6l3.4 1.2M24 22.2l3.2 2.4M22.2 24.1l2 3";

export const PINCHY_MARK_STROKE_WIDTH = 1.7;

/** The mark's inner SVG, every part painted with `color`. */
export function pinchyMarkSvgBody(color: string): string {
  return (
    `<path fill="${color}" d="${PINCHY_MARK_FILL}"/>` +
    `<path fill="none" stroke="${color}" stroke-width="${PINCHY_MARK_STROKE_WIDTH}" stroke-linecap="round" d="${PINCHY_MARK_STROKES}"/>`
  );
}

/** Square badge for favicons and the apple touch icon: sand tile, coral crab. */
export function renderPinchyBadgeSvg(options?: {
  background?: string;
  foreground?: string;
  stroke?: string;
  rounded?: boolean;
}): string {
  const background = options?.background ?? "#fbf7ef";
  const foreground = options?.foreground ?? "#d9532f";
  const rounded = options?.rounded !== false;
  const stroke = options?.stroke ?? (rounded ? "rgba(31, 41, 46, 0.12)" : "none");
  const hasStroke = stroke !== "none";
  const strokeAttrs = hasStroke ? ` stroke="${stroke}" stroke-width="0.8"` : "";
  const inset = hasStroke ? 0.4 : 0;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-4 -4 40 40">` +
    `<rect x="${-4 + inset}" y="${-4 + inset}" width="${40 - inset * 2}" height="${40 - inset * 2}" rx="${rounded ? 8.8 : 0}" fill="${background}"${strokeAttrs}/>` +
    `<g transform="translate(0 0.4)">${pinchyMarkSvgBody(foreground)}</g></svg>`
  );
}

// The two hooks the shared site uses (src/lib/og.ts); every brand's mark.ts exports them.

/** The mark for the share card's header, in coral whatever `color` the card asks for: a satori node. */
export function ogMark(_color: string) {
  const coral = "#d9532f";
  return {
    type: "svg",
    props: {
      width: 40,
      height: 40,
      viewBox: PINCHY_MARK_VIEWBOX,
      children: [
        { type: "path", props: { d: PINCHY_MARK_FILL, fill: coral } },
        {
          type: "path",
          props: { d: PINCHY_MARK_STROKES, fill: "none", stroke: coral, strokeWidth: PINCHY_MARK_STROKE_WIDTH, strokeLinecap: "round" },
        },
      ],
    },
  };
}

/** The square favicon and apple-touch badge. */
export function badgeSvg(options?: { rounded?: boolean }): string {
  return renderPinchyBadgeSvg({ rounded: options?.rounded ?? true });
}

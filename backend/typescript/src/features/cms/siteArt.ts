/**
 * ADR 1377 item 27 — drawn pictures for a page that has no photographs yet.
 *
 * A picture slot holds a library picture's token. It may instead hold `art:<name>`, one of
 * the compositions below. Each is only light and shade (white and black, part see-through),
 * and the shared sheet `styles/features/site-art.css` puts the site's own accent colour
 * behind it, so one drawing looks at home on every site. There is nothing to read in them,
 * so they are decoration: no alt text is asked for, and none is announced.
 *
 * A place that needs a picture of something real (a person, a product, a screen, a piece of
 * work, a logo) holds a stand-in instead, `art:pick-…`. It is unfinished work like a note:
 * the page cannot be published until a picture replaces it or it is removed.
 *
 * The frontend and backend copies of this file must be the same, byte for byte
 * (`adr1060-hero-art.test.ts` compares them).
 */
const W = 'fill="#fff"';
const K = 'fill="#000"';
const o = (n: number): string => `fill-opacity="${n}"`;
const arch = (x: number, w: number, top: number, look: string): string => `<path ${look} d="M${x} 1000V${top + w / 2}a${w / 2} ${w / 2} 0 0 1 ${w} 0V1000z"/>`;
/** A quarter disc filling one square of a tiled picture, from one of its corners. */
const quarter = (x: number, y: number, s: number, corner: 0 | 1 | 2 | 3, look: string): string => {
  const d = [`M${x} ${y}h${s}a${s} ${s} 0 0 1-${s} ${s}z`, `M${x + s} ${y}v${s}a${s} ${s} 0 0 1-${s}-${s}z`, `M${x + s} ${y + s}h-${s}a${s} ${s} 0 0 1 ${s}-${s}z`, `M${x} ${y + s}v-${s}a${s} ${s} 0 0 1 ${s} ${s}z`][corner];
  return `<path ${look} d="${d}"/>`;
};

const line = (width: number): string => `fill="none" stroke="#000" stroke-opacity=".5" stroke-width="${width}"`;
/** The "add" mark on a stand-in. */
const ADD = `<circle cx="1080" cy="700" r="64" ${W}/><path fill="none" stroke="#000" stroke-opacity=".7" stroke-width="14" stroke-linecap="round" d="M1050 700h60M1080 670v60"/>`;

const DRAWN = {
  sunrise: `<circle cx="1080" cy="560" r="330" ${W} ${o(0.16)}/><circle cx="1080" cy="560" r="235" ${W} ${o(0.34)}/><circle cx="1080" cy="560" r="150" ${W} ${o(0.75)}/><path ${K} ${o(0.16)} d="M0 700C260 560 480 560 760 680s560 130 840-20v340H0z"/><path ${K} ${o(0.24)} d="M0 820c300-110 620-70 900 0s480 60 700-30v210H0z"/>`,
  arches: `${arch(120, 620, 150, `${W} ${o(0.14)}`)}${arch(210, 440, 300, `${W} ${o(0.22)}`)}${arch(300, 260, 450, `${W} ${o(0.7)}`)}${arch(800, 460, 400, `${K} ${o(0.14)}`)}${arch(890, 280, 540, `${K} ${o(0.2)}`)}${arch(1310, 380, 230, `${W} ${o(0.24)}`)}<circle cx="1030" cy="230" r="92" ${W} ${o(0.8)}/><path ${K} ${o(0.2)} d="M0 900h1600v100H0z"/>`,
  orbit: `<g fill="none" stroke="#fff"><circle cx="800" cy="500" r="620" stroke-opacity=".16" stroke-width="3"/><circle cx="800" cy="500" r="460" stroke-opacity=".24" stroke-width="3"/><circle cx="800" cy="500" r="310" stroke-opacity=".34" stroke-width="3"/></g><circle cx="800" cy="500" r="180" ${W} ${o(0.8)}/><path ${K} ${o(0.18)} d="M927 373a180 180 0 0 1-254 254 220 220 0 0 0 254-254z"/><circle cx="1019" cy="281" r="46" ${W} ${o(0.95)}/><circle cx="354" cy="613" r="66" ${K} ${o(0.3)}/><circle cx="1330" cy="820" r="92" ${W} ${o(0.3)}/><circle cx="420" cy="14" r="120" ${K} ${o(0.12)}/>`,
  waves: `<path ${W} ${o(0.14)} d="M0 300c270-160 530-160 800 0s530 160 800 0v700H0z"/><path ${W} ${o(0.18)} d="M0 440c270 160 530 160 800 0s530-160 800 0v560H0z"/><path ${W} ${o(0.24)} d="M0 620c270-160 530-160 800 0s530 160 800 0v380H0z"/><path ${K} ${o(0.22)} d="M0 800c270 130 530 130 800 0s530-130 800 0v200H0z"/><circle cx="1260" cy="210" r="110" ${W} ${o(0.8)}/>`,
  blocks: [
    `<path ${W} ${o(0.12)} d="M0 0h400v500H0zM800 0h400v500H800zM400 500h400v500H400zM1200 500h400v500h-400z"/>`,
    quarter(0, 0, 400, 1, `${W} ${o(0.6)}`), quarter(400, 100, 400, 3, `${K} ${o(0.18)}`), quarter(1200, 100, 400, 0, `${W} ${o(0.34)}`),
    quarter(0, 600, 400, 2, `${K} ${o(0.26)}`), quarter(800, 500, 400, 0, `${W} ${o(0.75)}`), quarter(1200, 600, 400, 3, `${K} ${o(0.16)}`),
    `<circle cx="1000" cy="250" r="150" ${K} ${o(0.22)}/><circle cx="600" cy="750" r="150" ${W} ${o(0.38)}/>`,
  ].join(''),
  ridge: `<circle cx="430" cy="300" r="120" ${W} ${o(0.8)}/><path ${W} ${o(0.18)} d="M0 720 420 380l260 210 330-400 590 560v250H0z"/><path ${K} ${o(0.16)} d="M1010 190 760 493l130 507h710V750z"/><path ${K} ${o(0.2)} d="M0 860l360-240 330 230 300-190 610 250v90H0z"/><path ${K} ${o(0.2)} d="M0 940l520-90 460 80 620-110v180H0z"/>`,
  bloom: `<g transform="translate(800 520)">${[0, 60, 120, 180, 240, 300].map((r) => `<ellipse cy="-250" rx="150" ry="250" transform="rotate(${r})" ${W} ${o(0.2)}/>`).join('')}${[30, 90, 150, 210, 270, 330].map((r) => `<ellipse cy="-160" rx="86" ry="160" transform="rotate(${r})" ${K} ${o(0.13)}/>`).join('')}<circle r="92" ${W} ${o(0.85)}/></g><circle cx="150" cy="150" r="230" ${W} ${o(0.1)}/><circle cx="1500" cy="900" r="280" ${K} ${o(0.12)}/>`,
  sheets: `<rect x="250" y="210" width="640" height="860" rx="36" transform="rotate(-9 570 640)" ${K} ${o(0.16)}/><rect x="420" y="170" width="640" height="900" rx="36" transform="rotate(4 740 620)" ${W} ${o(0.32)}/><rect x="600" y="250" width="640" height="860" rx="36" ${W} ${o(0.88)}/><path ${K} ${o(0.12)} d="M680 590h480v30H680zM680 670h400v30H680zM680 750h440v30H680zM680 830h300v30H680z"/><rect x="680" y="330" width="480" height="190" rx="20" ${K} ${o(0.16)}/><circle cx="1370" cy="300" r="110" ${W} ${o(0.28)}/>`,
  pillars: `${arch(150, 260, 330, `${W} ${o(0.3)}`)}${arch(410, 260, 610, `${K} ${o(0.2)}`)}${arch(670, 260, 180, `${W} ${o(0.78)}`)}${arch(930, 260, 520, `${W} ${o(0.2)}`)}${arch(1190, 260, 400, `${K} ${o(0.16)}`)}<circle cx="1400" cy="190" r="110" ${W} ${o(0.85)}/><path ${W} ${o(0.12)} d="M1450 1000V560h150v440z"/><path ${K} ${o(0.2)} d="M0 930h1600v70H0z"/>`,
  weave: Array.from({ length: 8 }, (_, i) => `<rect x="${-100 + i * 230}" y="${i % 2 ? 120 : -160}" width="150" height="${i % 2 ? 1200 : 860}" rx="75" transform="rotate(24 800 500)" ${i % 3 === 1 ? K : W} ${o([0.16, 0.2, 0.34, 0.7, 0.16, 0.24, 0.42, 0.18][i]!)}/>`).join(''),
  // The second family: thin lines on a pale ground, for a page that is quieter.
  contour: Array.from({ length: 9 }, (_, i) => { const r = 90 + i * 88; return `<path ${line(4)} d="M${800 - r * 1.35} 520C${800 - r * 1.3} ${520 - r} ${800 - r * 0.3} ${520 - r * 1.15} ${800 + r * 0.35} ${520 - r * 0.8}S${800 + r * 1.5} ${520 - r * 0.2} ${800 + r * 1.25} ${520 + r * 0.45}S${800 + r * 0.1} ${520 + r * 1.05} ${800 - r * 0.5} ${520 + r * 0.85}S${800 - r * 1.4} ${520 + r * 0.6} ${800 - r * 1.35} 520z"/>`; }).join('') + `<circle cx="800" cy="520" r="34" ${K} ${o(0.62)}/>`,
  rays: Array.from({ length: 25 }, (_, i) => { const a = Math.PI * (i / 24); const at = (r: number): string => `${Math.round(800 - Math.cos(a) * r)} ${Math.round(860 - Math.sin(a) * r)}`; return `<path ${line(i % 4 === 0 ? 9 : 4)} d="M${at(270)}L${at(i % 2 ? 620 : 760)}"/>`; }).join('') + `<path ${K} ${o(0.62)} d="M590 860a210 210 0 0 1 420 0z"/><path ${line(4)} d="M0 860h1600"/>`,
  loops: [0, 1, 2, 3, 4, 5].map((i) => `<ellipse cx="800" cy="500" rx="560" ry="190" transform="rotate(${i * 30} 800 500)" ${line(i === 2 ? 10 : 4)}/>`).join('') + `<circle cx="800" cy="500" r="60" ${K} ${o(0.62)}/>`,
  lattice: Array.from({ length: 28 }, (_, i) => { const x = 200 + (i % 7) * 200; const y = 200 + Math.floor(i / 7) * 200; return [3, 9, 12, 20, 24].includes(i) ? `<circle cx="${x}" cy="${y}" r="100" ${K} ${o(0.14)}/><circle cx="${x}" cy="${y}" r="42" ${K} ${o(0.62)}/>` : `<circle cx="${x}" cy="${y}" r="100" ${line(4)}/>`; }).join(''),
  frame: `<path ${line(5)} d="M260 180h1080v640H260zM260 480h380M900 180v360h440M640 480v340M640 640h260"/><path ${line(4)} d="M640 480a160 160 0 0 1 160-160M900 540a130 130 0 0 0-130-130M900 640a180 180 0 0 1 180 180"/><path ${K} ${o(0.14)} d="M260 180h380v300H260z"/><path ${K} ${o(0.62)} d="M1140 640h120v120h-120z"/>`,
  // Stand-ins, each showing what belongs in its place. A page with one left cannot be published.
  'pick-portrait': `<circle cx="800" cy="395" r="150" ${K} ${o(0.26)}/><path ${K} ${o(0.26)} d="M480 1000c0-230 130-370 320-370s320 140 320 370z"/>${ADD}`,
  'pick-product': `<path ${K} ${o(0.1)} d="M0 780h1600v220H0z"/><ellipse cx="800" cy="790" rx="290" ry="34" ${K} ${o(0.16)}/><path ${K} ${o(0.26)} d="M745 210h110v90c0 40 95 70 95 170v270a50 50 0 0 1-50 50H700a50 50 0 0 1-50-50V470c0-100 95-130 95-170z"/><path ${W} ${o(0.6)} d="M690 520h220v150H690z"/>${ADD}`,
  'pick-screen': `<rect x="330" y="190" width="940" height="620" rx="30" ${W} ${o(0.85)}/><path ${K} ${o(0.2)} d="M360 190h880a30 30 0 0 1 30 30v50H330v-50a30 30 0 0 1 30-30z"/><path ${K} ${o(0.12)} d="M380 330h190v420H380zM620 330h270v180H620zM940 330h270v180H940zM620 560h590v40H620zM620 630h470v40H620zM620 700h530v40H620z"/>${ADD}`,
  'pick-project': `<rect x="360" y="190" width="880" height="620" rx="24" ${W} ${o(0.7)}/><circle cx="560" cy="360" r="66" ${K} ${o(0.24)}/><path ${K} ${o(0.26)} d="M400 760l270-290 150 150 160-210 220 290v60z"/>${ADD}`,
  'pick-logo': `<circle cx="470" cy="500" r="170" ${K} ${o(0.3)}/><path ${K} ${o(0.3)} d="M720 410h520v80H720zM720 550h340v60H720z"/>`,
} as const;

export type SiteArt = keyof typeof DRAWN;
export const SITE_ART = Object.keys(DRAWN) as SiteArt[];
const PREFIX = 'art:';
/** Is this a stand-in, waiting for a real picture? */
export const isPictureToChoose = (token: unknown): boolean => typeof token === 'string' && token.startsWith('art:pick-');
export const artToken = (name: SiteArt): string => `${PREFIX}${name}`;

/** The drawing a picture slot names, or null for a library picture (or an unknown name). */
export function siteArtOf(token: unknown): SiteArt | null {
  const name = typeof token === 'string' && token.startsWith(PREFIX) ? token.slice(PREFIX.length) : '';
  return Object.hasOwn(DRAWN, name) ? (name as SiteArt) : null;
}

/** The picture itself, for an `<img src>`. It ends in the token, which the sheet matches on. */
export function siteArtSrc(name: SiteArt): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 1000" width="1600" height="1000">${DRAWN[name]}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}#${artToken(name)}`;
}

/** The letters that stand for a person with no picture: "Ana María Ruiz" is AR. A note
 *  gives those of its own words. */
export function initialsOf(name: string): string {
  const words = name.replace(/\[TODO:?\s*([^\]]*)\]/gi, '$1').split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
  const ends = words.length > 1 ? [words[0]!, words[words.length - 1]!] : words;
  return ends.map((w) => (/[\p{L}\p{N}]/u.exec(w)?.[0] ?? '').toLocaleUpperCase()).join('');
}

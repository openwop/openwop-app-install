import './cmsEditor.css';

/** A small wireframe of a section type's layout, drawn from spans. */
export function SectionSketch({ type }: { type: string }): JSX.Element {
  const line = (w: string, key: string, kind = ''): JSX.Element => <span key={key} className={`cms-sk-line${kind ? ` cms-sk-line--${kind}` : ''}`} data-w={w} />;
  const box = (key: string, kind = ''): JSX.Element => <span key={key} className={`cms-sk-box${kind ? ` cms-sk-box--${kind}` : ''}`} />;
  const parts: Record<string, JSX.Element[]> = {
    hero: [line('60', 'h', 'head'), line('80', 'a'), line('50', 'b'), box('btn', 'btn')],
    richText: [line('45', 'h', 'head'), line('100', 'a'), line('95', 'b'), line('90', 'c'), line('70', 'd')],
    image: [box('img', 'img'), line('40', 'cap')],
    video: [line('45', 'h', 'head'), box('img', 'img'), line('60', 'cap')],
    cta: [line('55', 'h', 'head'), line('70', 'a'), box('btn', 'btn')],
    columns: [<span key="row" className="cms-sk-row">{box('a', 'col')}{box('b', 'col')}{box('c', 'col')}</span>],
    component: [box('img', 'img'), line('60', 'h', 'head'), line('80', 'a')],
    faq: [line('80', 'a', 'q'), line('80', 'b', 'q'), line('80', 'c', 'q')],
    statusTable: [line('100', 'a', 'item'), line('100', 'b', 'item'), line('100', 'c', 'item')],
    dateCalc: [box('a', 'field'), box('b', 'field'), line('50', 'h', 'head')],
    conversation: [line('80', 'a', 'q'), line('60', 'b', 'q'), box('img', 'quote')],
    featureIndex: [<span key="row" className="cms-sk-row">{box('a', 'col')}{box('b', 'tile')}</span>],
    decisionTree: [line('70', 'a', 'q'), box('b', 'btn'), box('c', 'btn')],
    scheduleSim: [line('90', 'a', 'item'), line('70', 'b', 'item'), line('80', 'c', 'item')],
    films: [<span key="row" className="cms-sk-row">{box('a', 'img')}{box('b', 'img')}{box('c', 'img')}</span>],
    marginCalc: [box('a', 'field'), box('b', 'field'), line('40', 'h', 'head')],
    allowanceGap: [line('100', 'a', 'item'), line('100', 'b', 'item'), line('45', 'h', 'head')],
    partyViews: [<span key="row" className="cms-sk-row">{box('a', 'btn')}{box('b', 'btn')}{box('c', 'btn')}</span>, line('90', 'a', 'item'), line('70', 'b', 'item')],
    stageChart: [<span key="row" className="cms-sk-row">{box('a', 'col')}{box('b', 'col')}{box('c', 'col')}{box('d', 'col')}</span>, line('40', 'h', 'head')],
    downtimeCalc: [line('70', 'h', 'head'), box('a', 'btn'), box('b', 'btn'), box('c', 'btn')],
    embed: [box('img', 'img')],
    quotes: [<span key="row" className="cms-sk-row">{box('a', 'quote')}{box('b', 'quote')}</span>],
    pricing: [<span key="row" className="cms-sk-row">{box('a', 'tier')}{box('b', 'tier')}{box('c', 'tier')}</span>],
    productGrid: [<span key="row" className="cms-sk-row">{box('a', 'tile')}{box('b', 'tile')}{box('c', 'tile')}{box('d', 'tile')}</span>],
    form: [box('a', 'field'), box('b', 'field'), box('btn', 'btn')],
    entityList: [line('100', 'a', 'item'), line('100', 'b', 'item'), line('100', 'c', 'item')],
    entityDetail: [<span key="row" className="cms-sk-row">{box('img', 'thumb')}<span className="cms-sk-stack">{line('70', 'h', 'head')}{line('90', 'a')}{line('60', 'b')}</span></span>],
  };
  return <span className="cms-sk" aria-hidden="true">{parts[type] ?? [box('x', 'img')]}</span>;
}

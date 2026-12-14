import { Fragment, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { MessageKey } from '../../i18n';
import { useT } from '../../i18n';
import { replyName, whyName } from '../../protocol/commands';
import { encodeFrame } from '../../protocol/frame';
import { JOINTS } from '../../protocol/joints';
import { Doc, Table } from './Doc';
import {
  commandRows, driveExample, driveRows, driveSteps, failureExample, frameExample, frameFields, hex, lineFacts, portRows, protocolCopy as fig,
  pythonExample, wires,
} from './hostProtocol';
import { commands, parts, refCopy as copy, type Block, type Cell, type Figure } from './protocolRef';
import { chapters } from './strings';
import { useDoc } from './useDoc';

/** 文字里 `…` 包起来的画成代码 */
function rich(text: string): ReactNode {
  return text.split('`').map((piece, k) => (k % 2 ? <code key={k}>{piece}</code> : <Fragment key={k}>{piece}</Fragment>));
}

/** 一格一格的字节：上面是字节，下面是这一格是什么（note 是第二行的小字）；没有字节的格（数据、内容）画成虚线 */
function Bytes({ cells }: { cells: readonly { bytes: string | null; label: string; note?: string }[] }) {
  return <div className="byte-strip">{cells.map(({ bytes, label, note }) => (
    <div key={label} className={bytes === null ? 'byte-cell open' : 'byte-cell'}>
      <code>{bytes ?? '…'}</code><span>{label}</span>{note && <small>{note}</small>}
    </div>
  ))}</div>;
}

/** 两边之间的连线：左边、箭头（上面可以写字）、右边 */
function Lines({ left, right, rows }: { left: string; right: string; rows: readonly { from?: string; to?: string; dir: 'right' | 'left' | 'none'; label?: string }[] }) {
  return <div className="lines">
    <strong>{left}</strong><span /><strong>{right}</strong>
    {rows.map(({ from, to, dir, label }, k) => <Fragment key={k}>
      <code>{from}</code><span className={`line ${dir}`}>{label}</span><code>{to}</code>
    </Fragment>)}
  </div>;
}

/** 正文里 { figure } 那一处画的图；字在 hostProtocol.ts */
function Picture({ figure }: { figure: Figure }) {
  const { t } = useT();
  const { i, word, prefix } = useDoc();
  switch (figure) {
    case 'wiring':
      return <>
        <Lines left={fig.controllerSide[i]} right={fig.computerSide[i]} rows={wires.map(([from, dir, to]) => ({ from, dir, to }))} />
        <ul className="facts">{lineFacts.map((fact) => <li key={fact}>{fact}</li>)}</ul>
        <p>{fig.setup[i]} <Link to={prefix + 'devGuide'}>{chapters.devGuide[i]}</Link></p>
        <Table head={[fig.computer[i], fig.port[i], fig.note[i]]} rows={portRows.map(([zh, english, port, zhNote, enNote]) =>
          [word(zh, english), <code key="port">{port}</code>, word(zhNote, enNote)])} />
      </>;
    case 'turns':
      return <Lines left={fig.host[i]} right={fig.controller[i]} rows={[{ dir: 'right', label: fig.request[i] }, { dir: 'left', label: fig.reply[i] }]} />;
    case 'frame': {
      const status = encodeFrame(frameExample.opcode, frameExample.seq);
      return <>
        <p>{fig.frameCaption[i]}</p>
        <Bytes cells={frameFields.map(({ label, at }) => ({ bytes: at ? hex(status.subarray(...at)) : null, label: label[i] }))} />
      </>;
    }
    case 'reply':
      return <div className="byte-forms">
        <div><strong>{fig.success[i]}</strong><Bytes cells={[{ bytes: '00', label: fig.success[i] }, { bytes: null, label: fig.content[i] }]} /></div>
        <div><strong>{fig.failure[i]}</strong><Bytes cells={[
          { bytes: hex([failureExample[0]]), label: fig.kind[i], note: `${failureExample[0]} ${replyName(failureExample[0])}` },
          { bytes: hex([failureExample[1]]), label: fig.reason[i], note: `${failureExample[1]} ${whyName(failureExample[1])}` },
        ]} /></div>
      </div>;
    case 'joints':
      return <p>{fig.jointOrder[i]}{JOINTS.map((j) => `${t(`joint.${j.name}` as MessageKey)} ${j.id}`).join(word('、', ', '))}</p>;
    case 'drive':
      return <>
        <p>{fig.driveCaption[i]}</p>
        <Bytes cells={driveRows.map(([offset, , zh, english, zhNote, enNote]) =>
          ({ bytes: hex([driveExample[offset]!]), label: word(zh, english), note: word(zhNote, enNote) }))} />
        <ol className="flow">{driveSteps.map(([zh, english, zhText, enText], k) =>
          <li key={k}><strong>{word(zh, english)}</strong><span>{word(zhText, enText)}</span></li>)}</ol>
      </>;
  }
}

function Blocks({ blocks }: { blocks: readonly Block[] }) {
  const { i, word } = useDoc();
  const cell = (c: Cell): ReactNode => rich(typeof c === 'object' ? c[i] : String(c));
  return <>{blocks.map((b, k) => {
    if ('p' in b) return <p key={k}>{rich(b.p[i])}</p>;
    if ('h3' in b) return <h3 key={k}>{b.h3[i]}</h3>;
    if ('ul' in b) return <ul key={k}>{b.ul.map((item, n) => <li key={n}>{rich(item[i])}</li>)}</ul>;
    if ('ol' in b) return <ol key={k}>{b.ol.map((item, n) => <li key={n}>{rich(item[i])}</li>)}</ol>;
    if ('table' in b) return <Table key={k} head={b.table.map((h) => h[i])} rows={b.rows.map((row) => row.map(cell))} />;
    if ('figure' in b) return <Picture key={k} figure={b.figure} />;
    if ('fields' in b) {
      return <Table key={k} head={[copy.offset[i], copy.type[i], copy.content[i]]}
        rows={b.fields.map(([offset, type, zh, en]) => [String(offset), <code key="type">{type}</code>, rich(word(zh, en))])} />;
    }
    return <Table key={k} head={[copy.example[i], copy.bytes[i]]} rows={b.frames.map(({ label, opcode, seq, data }) =>
      [label[i], <code key="bytes">{hex(encodeFrame(opcode, seq, Uint8Array.from(data)))}</code>])} />;
  })}</>;
}

/**
 * 「通信协议」一章：通道、一问一答、帧、回复、命令、谁在动舵机，每条命令一节（让 Oxbot Duck 走起来的四条展开着），最后是 Python 示例。
 * 正文在 protocolRef.ts，图和例子在 hostProtocol.ts（测试拿固件的对照数据核对）
 */
export function HostProtocolPage() {
  const { en, i } = useDoc();
  const name = new Map(commandRows.map(([op, n, zh, english]) => [op, { n, does: [zh, english] as const }]));
  return <Doc chapter="hostProtocol">
    <p>{copy.intro[i]}</p>
    {parts.map((part) => <Fragment key={part.title[1]}><h2>{part.title[i]}</h2><Blocks blocks={part.blocks} /></Fragment>)}
    <h2>{copy.commands[i]}</h2>
    <p>{rich(copy.commandsIntro[i])}</p>
    {commands.map((c) => <details key={c.op} open={c.open}>
      <summary><strong>{name.get(c.op)?.n}</strong>{i ? ` (${c.op})` : `（${c.op}）`} · {name.get(c.op)?.does[i]}</summary>
      <Blocks blocks={c.blocks} />
    </details>)}
    <h2>{fig.python[i]}</h2>
    <p>{fig.pythonIntro[i]}</p>
    <pre><code>{pythonExample(en)}</code></pre>
  </Doc>;
}

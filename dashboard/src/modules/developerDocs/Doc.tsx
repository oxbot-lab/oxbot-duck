// 开发文档每一章共用的外壳：标题、从连接页进来时的目录，和几章都用的图、表。每章的页面和文字在它自己的 XxxPage.tsx 里。

import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { chapters, common, type Chapter } from './strings';
import { useDoc } from './useDoc';
import './docs.css';

/** 一章：标题；从连接页进来时没有菜单，标题下面列出本手册的各章 */
export function Doc({ chapter, children }: { chapter: Chapter; children: ReactNode }) {
  const { i, offline, prefix } = useDoc();
  return <article className="liquid glass-card card developer-doc">
    <h1>{chapters[chapter][i]}</h1>
    {offline && <nav aria-label={common.contents[i]}>{(Object.keys(chapters) as Chapter[]).map((id) =>
      <Link key={id} aria-current={id === chapter ? 'page' : undefined} to={prefix + id}>{chapters[id][i]}</Link>)}</nav>}
    {children}
  </article>;
}

/** 一张图：点开看原图，下面是说明和出处 */
export function Figure({ src, caption, source }: { src: string; caption: string; source: string }) {
  const { i } = useDoc();
  return <figure>
    <a href={src} target="_blank" rel="noreferrer"><img loading="lazy" src={src} alt={caption} /></a>
    <figcaption>{caption} · <a href={source} target="_blank" rel="noreferrer">{common.reference[i]}</a></figcaption>
  </figure>;
}

/** 一张表：每行的第一格是这一行的名字 */
export function Table({ head, rows }: { head: readonly string[]; rows: readonly (readonly ReactNode[])[] }) {
  return <table>
    <thead><tr>{head.map((h) => <th key={h}>{h}</th>)}</tr></thead>
    <tbody>{rows.map((cells, r) => <tr key={r}>{cells.map((cell, c) => c ? <td key={c}>{cell}</td> : <th key={c} scope="row">{cell}</th>)}</tr>)}</tbody>
  </table>;
}

/** 背景的四团色块，透过玻璃卡片看得到 */
export function Ambient() {
  return (
    <div className="ambient" aria-hidden="true">
      <div className="blob blob-rose" />
      <div className="blob blob-blue" />
      <div className="blob blob-peach" />
      <div className="blob blob-lilac" />
    </div>
  );
}

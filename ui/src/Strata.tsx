/** The picture on the first screen: rock layers named after endpoints, broken by a fault. Drawn from sines, not an image. */
const WIDTH = 1440;
const HEIGHT = 430;
const GAP = 45;
const BEDS = [
  { fill: 'bed4', height: 52, name: 'GET /users', dark: true },
  { fill: 'bed3', height: 66, name: 'POST /users', dark: true },
  { fill: 'bed2', height: 58, name: 'PUT /users/{id}' },
  { fill: 'seam', height: 14 },
  { fill: 'bed1', height: 72, name: 'GET /orders' },
  { fill: 'bed3', height: 60, name: 'POST /orders', dark: true },
  { fill: 'deep', height: 300, name: 'DELETE /orders/{id}' },
];
const ground = (x: number) => 38 + Math.sin(x / 310) * 13 + Math.sin(x / 127 + 1) * 4 + x * 0.018;
const wobble = (x: number, i: number) => (i ? Math.sin(x / 420 + i * 0.8) * 5 : 0);
/** Where the fault crosses a height. */
const fault = (y: number) => 900 - (260 / 490) * y;

const DRAWN = BEDS.map((bed, i) => {
  const above = BEDS.slice(0, i).reduce((sum, b) => sum + b.height, 0);
  const top: string[] = [];
  const bottom: string[] = [];
  for (let x = 0; x <= WIDTH; x += 20) {
    top.push(`${x} ${(ground(x) + above + wobble(x, i)).toFixed(1)}`);
    bottom.unshift(`${x} ${(ground(x) + above + bed.height + wobble(x, i + 1)).toFixed(1)}`);
  }
  const middle = (x: number) => ground(x) + above + Math.min(bed.height, 60) / 2 + 5;
  const left = fault(middle(760)) - 34;
  const right = fault(middle(860)) + GAP + 34;
  return { ...bed, d: `M${top.join('L')}L${bottom.join('L')}Z`, labels: [{ x: left, y: middle(left) }, { x: right, y: middle(right) }] };
});
const EDGE = [0, HEIGHT + 60].map((y) => `${fault(y)} ${y}`);
const FAR = [-200, HEIGHT + 60].map((y) => `${fault(y) + GAP} ${y}`);

const Side = ({ side }: { side: 0 | 1 }) => (
  <g className={side ? 'slipped' : undefined}>
    <g clipPath={`url(#side${side})`}>
      {DRAWN.map(({ fill, d, name, dark, labels }) => (
        <g key={d}>
          <path d={d} fill={`var(--${fill})`} />
          {name ? <text x={labels[side]!.x} y={labels[side]!.y} textAnchor={side ? 'start' : 'end'} fill={dark ? '#13241f' : '#fff'}>{name}</text> : null}
        </g>
      ))}
    </g>
  </g>
);

export const Strata = ({ open }: { open: boolean }) => (
  <svg className={open ? 'strata open' : 'strata'} viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="xMidYMin slice" aria-hidden="true">
    <clipPath id="side0"><path d={`M0 0L${EDGE.join('L')}L0 ${HEIGHT + 60}Z`} /></clipPath>
    <clipPath id="side1"><path d={`M${FAR[0]}H${WIDTH}V${HEIGHT + 60}L${FAR[1]}Z`} /></clipPath>
    <Side side={0} />
    <Side side={1} />
  </svg>
);

import { PRIORITY_STYLE, type Priority } from '../lib/display';

/** Priority shape and color (SDD 12.2). The shape alone tells priorities apart. */
export function PriorityIcon({ priority, size = 20 }: { priority: Priority; size?: number }) {
  const { color, shape, label } = PRIORITY_STYLE[priority];
  const common = { fill: color, stroke: '#212121', strokeWidth: 1.5 };
  let el;
  switch (shape) {
    case 'octagon':
      el = <polygon points="7,1 17,1 23,7 23,17 17,23 7,23 1,17 1,7" {...common} />;
      break;
    case 'triangle':
      el = <polygon points="12,1 23,22 1,22" {...common} />;
      break;
    case 'diamond':
      el = <polygon points="12,1 23,12 12,23 1,12" {...common} />;
      break;
    default:
      el = <circle cx="12" cy="12" r="10.5" {...common} />;
  }
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" role="img" aria-label={`${label} priority`} style={{ flex: 'none', verticalAlign: 'middle' }}>
      {el}
    </svg>
  );
}

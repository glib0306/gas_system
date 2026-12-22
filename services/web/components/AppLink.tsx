import Link from 'next/link';
import { forwardRef, type AnchorHTMLAttributes } from 'react';

type Props = AnchorHTMLAttributes<HTMLAnchorElement> & { href: string };

/**
 * Client-side link for Next 12. Next 12's Link needs a single <a> child and
 * drops className and other props given to it, so this renders the <a> itself.
 * It also works as an MUI `component` prop (Button component={AppLink}).
 */
export const AppLink = forwardRef<HTMLAnchorElement, Props>(function AppLink({ href, ...rest }, ref) {
  return (
    <Link href={href} passHref>
      <a ref={ref} {...rest} />
    </Link>
  );
});

import type { ReactNode } from 'react';
import { HTMLBox } from '../html-box';
import type { RenderElement } from './paper.types';

/**
 * Default element renderer used when `<Paper>` receives no `renderElement`:
 * renders `data.label` inside an {@link HTMLBox}. Shared by client portals and
 * the server paper tree builder.
 */
export const defaultRenderElement: RenderElement<Record<string, unknown>> = (data) => {
  const label = (data as { label?: ReactNode } | undefined)?.label;
  return <HTMLBox>{label}</HTMLBox>;
};

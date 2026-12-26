import { describe, expect, it } from 'vitest';
import { isOnClass, isToolButton } from '../src/ui/ribbonDropdowns';

describe('number on the Indicators & Strategies menus', () => {
  it('counts a switched-on tool, whatever its class is called', () => {
    for (const c of ['rbig on', 'rbig active', 'rbig ct-on', 'ofsItem on', 'icc-on rbig', 'nw-rib-on']) expect(isOnClass(c), c).toBe(true);
    for (const c of ['', 'rbig', 'rbig open', 'icon', 'rbig button', 'ct-one', 'on-hold', 'inactive', 'config-only']) expect(isOnClass(c), c).toBe(false);
  });
  it('leaves out scan, settings and performance buttons', () => {
    for (const id of ['iccBtn', 'ct-adx-orb', 'msnrChartBtn', 'ct-qf-scanner', '']) expect(isToolButton(id, 'rbig'), id).toBe(true);
    for (const id of ['msnrPerfBtn', 'adx-orb-scanBtn', 'otScanBtn', 'crmSettingsBtn', 'alxSetBtn']) expect(isToolButton(id, 'rbig'), id).toBe(false);
    expect(isToolButton('', 'mps-gear')).toBe(false);
  });
});

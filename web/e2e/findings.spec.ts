import { test, expect } from '@playwright/test';
import { adminLoginAPI, resetServerState } from './helpers/auth';

const finding = {
  id: 8, scan_id: 45, artifact_id: 'wheel-1.0.whl', cve_id: 'CVE-2026-1234',
  severity: 'HIGH', package: 'lib+demo', package_version: '1.0.0', fixed_version: '1.1.0',
  repo_type: 'pypi', project: 'widgets', repo: 'wheels', occurrences: 1,
};
const scan = {
  id: 45, artifact_id: finding.artifact_id, artifact_kind: 'pypi', status: 'done',
  finished_at: '2026-12-01T10:00:00Z', severity_summary_json: '{"high":1,"low":1}',
};

test.beforeEach(async ({ page }) => {
  await adminLoginAPI(page.request);
  await resetServerState(page.request);
  // Deterministic reports, real routing, setup, session and dashboard stats.
  await page.route('**/api/v1/dashboard', async route => {
    const stats = await (await route.fetch()).json();
    await route.fulfill({ json: {
      ...stats, scan_findings: { scanned: 1, high: 1, low: 1 }, high_severity: [finding],
    } });
  });
  await page.route('**/api/v1/dashboard/findings?*', route => route.fulfill({
    json: { items: [finding], has_more: false },
  }));
  await page.route('**/api/v1/scans/45', route => route.fulfill({ json: scan }));
  await page.route('**/api/v1/scans/45/vulnerabilities?*', route => route.fulfill({ json: [
    { ...finding, package_name: finding.package, title: 'Update demo library', description: 'Install the fixed version.' },
    { ...finding, id: 9, package_name: 'lib+demo-tools', severity: 'LOW', fixed_version: '', title: 'Different package' },
  ] }));
});

test('dashboard opens the precise finding, including punctuation, and exposes the fix', async ({ page }) => {
  await page.goto('/');
  const shortcut = page.getByRole('link', { name: /CVE-2026-1234/ });
  await expect(shortcut).toContainText('Fixed in 1.1.0');
  await shortcut.click();
  await expect(page).toHaveURL(/\/projects\/widgets\/pypi\/wheels\/scans\/45\?cve=CVE-2026-1234&package=lib%2Bdemo/);
  await expect(page.getByRole('heading', { name: 'Scan report' })).toBeVisible();
  await expect(page.getByText('Different package')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Download SBOM' })).toHaveCount(0);
  await expect(page.getByText('1.1.0', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /Details for CVE-2026-1234/ }).press('Enter');
  await expect(page.getByText('Install the fixed version.')).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(page.getByText('Different package')).toBeVisible();
  await page.getByRole('checkbox', { name: /Fix available/ }).click();
  await expect(page.getByText('Different package')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Back to repo' })).toHaveAttribute('href', '/projects/widgets/pypi/wheels?tab=scan');
});

test('mobile findings list works without a query and retains filters on back', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByRole('link', { name: /View findings/ }).click();
  await expect(page).toHaveURL(/\/findings$/);
  await expect(page.getByText('Fixed in 1.1.0')).toBeVisible();
  await page.getByRole('button', { name: 'High', exact: true }).click();
  await page.getByRole('checkbox', { name: 'Fix available' }).click();
  await expect(page).toHaveURL(/severity=high&fix=1/);
  const main = page.getByRole('main');
  await expect.poll(() => main.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.getByRole('link', { name: /CVE-2026-1234/ }).click();
  await expect(page.getByText('1.1.0', { exact: true })).toBeVisible();
  expect(await main.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.goBack();
  await expect(page.getByRole('checkbox', { name: 'Fix available' })).toBeChecked();
  await page.getByRole('button', { name: 'Open navigation' }).click();
  await page.getByRole('link', { name: 'Projects', exact: true }).click();
  await expect(page).toHaveURL(/\/projects$/);
});

test('failed scan cannot be mistaken for a clean result', async ({ page }) => {
  await page.route('**/api/v1/scans/47', route => route.fulfill({
    json: { ...scan, id: 47, status: 'failed', last_error: 'Test failure' },
  }));
  await page.goto('/projects/widgets/pypi/wheels/scans/47');
  await expect(page.getByRole('heading', { name: 'Scan failed' })).toBeVisible();
  await expect(page.getByText('Test failure')).toBeVisible();
  await expect(page.getByText(/clean|no findings reported/i)).toHaveCount(0);
});

// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { AccessMapLinkProvider, OpenInAccessMapLink } from './OpenInAccessMapLink';

afterEach(cleanup);

describe('OpenInAccessMapLink', () => {
  it('renders /access-map?node=<kind>:<id> when allowed and fails closed when not allowed', () => {
    render(
      <MemoryRouter>
        <OpenInAccessMapLink nodeId="task:11111111-1111-4111-8111-111111111111" />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('link', { name: 'Open in Access map' })).not.toBeInTheDocument();

    cleanup();
    render(
      <MemoryRouter>
        <AccessMapLinkProvider allowed>
          <OpenInAccessMapLink nodeId="task:11111111-1111-4111-8111-111111111111" />
        </AccessMapLinkProvider>
      </MemoryRouter>,
    );
    const compactLink = screen.getByRole('link', { name: 'Open in Access map' });
    expect(compactLink).toHaveAttribute(
      'href',
      '/access-map?node=task%3A11111111-1111-4111-8111-111111111111',
    );
    expect(compactLink).toHaveClass('btn', 'btn-secondary', 'btn-compact', 'open-in-access-map-link');

    cleanup();
    render(
      <MemoryRouter>
        <AccessMapLinkProvider allowed>
          <OpenInAccessMapLink nodeId="task:11111111-1111-4111-8111-111111111111" size="standard" />
        </AccessMapLinkProvider>
      </MemoryRouter>,
    );
    const stdLink = screen.getByRole('link', { name: 'Open in Access map' });
    expect(stdLink).toHaveClass('btn', 'btn-secondary', 'open-in-access-map-link');
    expect(stdLink).not.toHaveClass('btn-compact');
  });
});

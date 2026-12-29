import { clientsPlace, clientsQuery, shootPages, studioPages, type ClientsPlace } from './pages';

const open = (query: string) => clientsPlace(new URLSearchParams(query));

describe('addresses of the Clients pages', () => {
  it('opens the page each address was written for', () => {
    const places: ClientsPlace[] = [
      { section: 'shoots' },
      { shoot: 'a', section: 'shoots' },
      ...studioPages.map(({ id }) => ({ section: id })),
      ...shootPages.filter(({ id }) => id !== 'orders').map(({ id }) => ({ shoot: 'a', section: id })),
      { shoot: 'a', section: 'orders', part: 'edit' },
      { shoot: 'a', section: 'orders', part: 'deliver' },
    ];
    for (const place of places) {
      expect(open(clientsQuery(place))).toEqual(place);
    }
    expect(new Set(places.map((place) => clientsQuery(place))).size).toBe(places.length);
  });

  it('still opens what emails, notifications, the editor and Stripe link to', () => {
    expect(open('section=inquiries')).toEqual({ section: 'inquiries' });
    expect(open('section=website').section).toBe('inquiries');
    expect(open('section=booking-types').section).toBe('booking-types');
    expect(open('section=payments').section).toBe('payments');
    expect(open('shoot=a&section=galleries')).toEqual({ shoot: 'a', section: 'galleries' });
  });

  it("opens the list for a shoot's page without a shoot, and for an unknown page", () => {
    expect(open('section=galleries')).toEqual({ section: 'shoots' });
    expect(open('section=edit')).toEqual({ section: 'shoots' });
    expect(open('section=nonsense').section).toBe('shoots');
  });
});

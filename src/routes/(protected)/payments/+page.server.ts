import { redirect } from '@sveltejs/kit';

// Payments (sprint 2–3) grows here; for now its one section is Wages Due.
export const load = () => redirect(307, '/payments/wages');

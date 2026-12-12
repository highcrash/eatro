import { UnauthorizedException } from '@nestjs/common';

import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';

/** "Can access POS" also holds for the browser POS, not only the paired terminal. No database needed. */
describe('browser POS access', () => {
  const row = { role: 'CASHIER', canAccessPos: true, isActive: true, deletedAt: null as Date | null };
  const setup = (over: Partial<typeof row>) => {
    const prisma = { staff: { findUnique: jest.fn().mockResolvedValue({ ...row, ...over }) } };
    const service = new AuthService(prisma as never, { sign: () => 'token' } as never, { getOrThrow: () => 's', get: () => '30d' } as never, {} as never);
    const user = { id: 's1', email: 'a@b.test', role: over.role ?? row.role, branchId: 'b1', name: 'Support', branch: { name: 'Main' } };
    return { controller: new AuthController(service), user };
  };
  const login = ({ controller, user }: ReturnType<typeof setup>, app?: 'pos') => controller.login({ user }, { email: user.email, password: 'x', app });
  const access = ({ controller }: ReturnType<typeof setup>) => controller.posAccess({ sub: 's1' } as never);

  it('refuses the POS login without the tick, but not the chat or admin login', async () => {
    const s = setup({ canAccessPos: false });
    await expect(login(s, 'pos')).rejects.toThrow(new UnauthorizedException('POS access has been disabled for this account'));
    await expect(login(s)).resolves.toMatchObject({ accessToken: 'token' });
  });

  it('lets in staff with the tick, and Owner and Manager always', async () => {
    await expect(login(setup({}), 'pos')).resolves.toMatchObject({ accessToken: 'token' });
    for (const role of ['OWNER', 'MANAGER']) await expect(login(setup({ role, canAccessPos: false }), 'pos')).resolves.toMatchObject({ accessToken: 'token' });
  });

  it('tells an open session when access was taken away or the account was closed', async () => {
    await expect(access(setup({}))).resolves.toEqual({ allowed: true });
    await expect(access(setup({ canAccessPos: false }))).resolves.toEqual({ allowed: false });
    await expect(access(setup({ isActive: false }))).resolves.toEqual({ allowed: false });
    await expect(access(setup({ deletedAt: new Date() }))).resolves.toEqual({ allowed: false });
  });
});

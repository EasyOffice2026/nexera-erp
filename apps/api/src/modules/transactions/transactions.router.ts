import {
  contactInputSchema,
  contactKinds,
  hasPermission,
  transactionInputSchema,
  transactionsQuerySchema,
} from '@nexera/shared';
import { Router } from 'express';
import { z } from 'zod';
import { errors } from '../../lib/http-errors';
import { parseWith } from '../../lib/validate';
import { actorOf, requirePermission } from '../../middleware/authenticate';
import type { TransactionsService } from './transactions.service';

const idSchema = z.string().uuid();
const kindQuerySchema = z.object({ kind: z.enum(contactKinds).optional() });
const voidBodySchema = z.object({
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
});

// Mounted under /companies/:companyId/transactions.
export function createTransactionsRouter(service: TransactionsService): Router {
  const router = Router({ mergeParams: true });
  const view = requirePermission('reports.view');
  const write = requirePermission('journals.write');
  const post = requirePermission('journals.post');
  const companyOf = (params: Record<string, unknown>) => parseWith(idSchema, params.companyId);

  router.get('/contacts', view, async (req, res) => {
    const query = parseWith(kindQuerySchema, req.query);
    res.json(await service.listContacts(actorOf(req), companyOf(req.params), query.kind));
  });

  router.post('/contacts', write, async (req, res) => {
    const input = parseWith(contactInputSchema, req.body);
    res.status(201).json(await service.createContact(actorOf(req), companyOf(req.params), input));
  });

  router.put('/contacts/:contactId', write, async (req, res) => {
    const input = parseWith(contactInputSchema, req.body);
    res.json(
      await service.updateContact(
        actorOf(req),
        companyOf(req.params),
        parseWith(idSchema, req.params.contactId),
        input,
      ),
    );
  });

  router.delete('/contacts/:contactId', write, async (req, res) => {
    await service.deleteContact(
      actorOf(req),
      companyOf(req.params),
      parseWith(idSchema, req.params.contactId),
    );
    res.status(204).end();
  });

  router.get('/', view, async (req, res) => {
    const query = parseWith(transactionsQuerySchema, req.query);
    res.json(await service.list(actorOf(req), companyOf(req.params), query));
  });

  router.post('/', write, async (req, res) => {
    const actor = actorOf(req);
    const input = parseWith(transactionInputSchema, req.body);
    if (input.post && (!req.auth?.role || !hasPermission(req.auth.role, 'journals.post'))) {
      throw errors.forbidden();
    }
    res.status(201).json(await service.create(actor, companyOf(req.params), input));
  });

  router.get('/:id', view, async (req, res) => {
    res.json(
      await service.get(actorOf(req), companyOf(req.params), parseWith(idSchema, req.params.id)),
    );
  });

  router.post('/:id/post', post, async (req, res) => {
    res.json(
      await service.post(actorOf(req), companyOf(req.params), parseWith(idSchema, req.params.id)),
    );
  });

  router.post('/:id/void', post, async (req, res) => {
    const body = parseWith(voidBodySchema, req.body ?? {});
    res.json(
      await service.voidTransaction(
        actorOf(req),
        companyOf(req.params),
        parseWith(idSchema, req.params.id),
        body.date,
      ),
    );
  });

  router.delete('/:id', write, async (req, res) => {
    await service.deleteDraft(
      actorOf(req),
      companyOf(req.params),
      parseWith(idSchema, req.params.id),
    );
    res.status(204).end();
  });

  return router;
}

import { describe, it, expect } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import {
  queryLeadTransferRequestDocs,
  type TransferRequestDocLike,
  type TransferRequestQueryLike,
} from './leadTransfer.service';

interface FakeReqData {
  status: 'pending' | 'approved' | 'rejected';
  requesterId: string;
  createdAt?: Timestamp;
}

function makeDoc(id: string, data: FakeReqData): TransferRequestDocLike {
  return {
    id,
    data: () => data,
  };
}

/**
 * Simula una colección de Firestore sin índices compuestos:
 * - Orden por defecto por ID (lexicográfico) cuando no hay orderBy.
 * - Falla si se combinan múltiples where o where + orderBy (índice compuesto).
 */
class FakeTransferCollection implements TransferRequestQueryLike<TransferRequestDocLike> {
  constructor(
    private readonly allDocs: TransferRequestDocLike[],
    private readonly filters: Array<{ field: string; value: unknown }> = [],
    private readonly order: { field: string; dir: 'asc' | 'desc' } | null = null,
    private readonly maxLimit: number | null = null
  ) {}

  where(fieldPath: string, _op: unknown, value: unknown): TransferRequestQueryLike<TransferRequestDocLike> {
    if (this.filters.length > 0 || this.order) {
      throw new Error('Composite index required in test mock');
    }
    return new FakeTransferCollection(
      this.allDocs,
      [...this.filters, { field: fieldPath, value }],
      this.order,
      this.maxLimit
    );
  }

  orderBy(fieldPath: string, directionStr: 'asc' | 'desc' = 'asc'): TransferRequestQueryLike<TransferRequestDocLike> {
    if (this.filters.length > 0) {
      throw new Error('Composite index required in test mock');
    }
    return new FakeTransferCollection(
      this.allDocs,
      this.filters,
      { field: fieldPath, dir: directionStr },
      this.maxLimit
    );
  }

  limit(n: number): TransferRequestQueryLike<TransferRequestDocLike> {
    return new FakeTransferCollection(this.allDocs, this.filters, this.order, n);
  }

  async get(): Promise<{ docs: TransferRequestDocLike[] }> {
    let result = this.allDocs.filter((doc) => {
      const data = doc.data();
      return this.filters.every((f) => data[f.field] === f.value);
    });

    if (this.order) {
      const dir = this.order.dir === 'desc' ? -1 : 1;
      const field = this.order.field;
      result = result
        .filter((d) => d.data()[field] !== undefined)
        .sort((a, b) => {
          const av = a.data()[field]?.toMillis?.() ?? 0;
          const bv = b.data()[field]?.toMillis?.() ?? 0;
          return (av - bv) * dir;
        });
    } else {
      result = [...result].sort((a, b) => a.id.localeCompare(b.id));
    }

    if (this.maxLimit !== null) {
      result = result.slice(0, this.maxLimit);
    }

    return { docs: result };
  }
}

describe('queryLeadTransferRequestDocs', () => {
  it('incluye TODAS las solicitudes pending aunque haya >100 resueltas más nuevas o antes por ID', async () => {
    const docs: TransferRequestDocLike[] = [];

    // 110 resueltas con IDs "a-000".."a-109" y fechas más recientes que las pendientes
    for (let i = 0; i < 110; i++) {
      const padded = String(i).padStart(3, '0');
      docs.push(
        makeDoc(`a-${padded}`, {
          status: i % 2 === 0 ? 'approved' : 'rejected',
          requesterId: 'adv-1',
          createdAt: Timestamp.fromMillis(2_000_000 + i * 1_000),
        })
      );
    }

    // 8 pendientes con IDs "z-0".."z-7" y fechas más antiguas (quedarían fuera de cualquier top 100)
    for (let i = 0; i < 8; i++) {
      docs.push(
        makeDoc(`z-${i}`, {
          status: 'pending',
          requesterId: 'adv-2',
          createdAt: Timestamp.fromMillis(1_000_000 + i * 1_000),
        })
      );
    }

    const col = new FakeTransferCollection(docs);

    const allDocs = await queryLeadTransferRequestDocs(col, {
      isAdmin: true,
      uid: 'admin-1',
      status: 'all',
    });

    const pending = allDocs.filter((d) => d.data().status === 'pending');
    const history = allDocs.filter((d) => d.data().status !== 'pending');

    expect(pending).toHaveLength(8);
    expect(history).toHaveLength(100);
    // Sin duplicados cuando una pendiente también entra en las 100 más recientes
    expect(new Set(allDocs.map((d) => d.id)).size).toBe(allDocs.length);
  });

  it('no duplica solicitudes pending que también aparecen en las 100 más recientes', async () => {
    const docs: TransferRequestDocLike[] = [
      makeDoc('req-1', {
        status: 'pending',
        requesterId: 'adv-1',
        createdAt: Timestamp.fromMillis(5_000),
      }),
      makeDoc('req-2', {
        status: 'approved',
        requesterId: 'adv-1',
        createdAt: Timestamp.fromMillis(4_000),
      }),
    ];

    const col = new FakeTransferCollection(docs);
    const allDocs = await queryLeadTransferRequestDocs(col, {
      isAdmin: true,
      uid: 'admin-1',
      status: 'all',
    });

    expect(allDocs.map((d) => d.id)).toEqual(['req-1', 'req-2']);
  });

  it('filtra correctamente approved y rejected para admin', async () => {
    const docs = [
      makeDoc('1', { status: 'pending', requesterId: 'a', createdAt: Timestamp.fromMillis(1000) }),
      makeDoc('2', { status: 'approved', requesterId: 'a', createdAt: Timestamp.fromMillis(2000) }),
      makeDoc('3', { status: 'rejected', requesterId: 'a', createdAt: Timestamp.fromMillis(3000) }),
    ];
    const col = new FakeTransferCollection(docs);

    const approved = await queryLeadTransferRequestDocs(col, {
      isAdmin: true,
      uid: 'admin-1',
      status: 'approved',
    });
    expect(approved.map((d) => d.id)).toEqual(['2']);

    const rejected = await queryLeadTransferRequestDocs(col, {
      isAdmin: true,
      uid: 'admin-1',
      status: 'rejected',
    });
    expect(rejected.map((d) => d.id)).toEqual(['3']);
  });

  it('para asesor no admin filtra por requesterId y status sin requerir índice compuesto', async () => {
    const docs = [
      makeDoc('1', { status: 'pending', requesterId: 'adv-1', createdAt: Timestamp.fromMillis(1000) }),
      makeDoc('2', { status: 'approved', requesterId: 'adv-1', createdAt: Timestamp.fromMillis(2000) }),
      makeDoc('3', { status: 'pending', requesterId: 'adv-2', createdAt: Timestamp.fromMillis(3000) }),
    ];
    const col = new FakeTransferCollection(docs);

    const pendingOwn = await queryLeadTransferRequestDocs(col, {
      isAdmin: false,
      uid: 'adv-1',
      status: 'pending',
    });
    expect(pendingOwn.map((d) => d.id)).toEqual(['1']);

    const allOwn = await queryLeadTransferRequestDocs(col, {
      isAdmin: false,
      uid: 'adv-1',
      status: 'all',
    });
    expect(allOwn.map((d) => d.id)).toEqual(['2', '1']);
  });
});

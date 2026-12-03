import { ref, uploadBytesResumable, getDownloadURL } from 'firebase/storage';
import { collection, getDocs, query, orderBy } from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import { storage, db, functions } from '@/config/firebase';
import { listLeadsPage } from '@/features/leads/services/leadsPage.service';
import { listAdvisors, type Advisor } from '@/features/leads/services/advisors.service';
import { createContact } from '@/features/inbox/services/contacts.service';
import type {
  EvidenceAttachmentItem,
  PhotoEvidenceItem,
  SearchLeadResult,
  SubmitPhotoEvidenceInput,
  SubmitPhotoEvidenceResult,
} from '../types';

export interface UploadProgress {
  percent: number;
  state:   'running' | 'paused' | 'error' | 'success';
}

export interface UploadResult {
  downloadUrl: string;
  storagePath: string;
}

const STORAGE_KEY_PREFIX = 'meraki:photo_evidence:v1:';

function getStorageKey(companyId: string): string {
  return `${STORAGE_KEY_PREFIX}${companyId}`;
}

export function getLocalEvidenceRecords(companyId: string): PhotoEvidenceItem[] {
  try {
    const raw = localStorage.getItem(getStorageKey(companyId));
    if (!raw) return [];
    return JSON.parse(raw) as PhotoEvidenceItem[];
  } catch {
    return [];
  }
}

export function saveLocalEvidenceRecord(companyId: string, item: PhotoEvidenceItem): void {
  try {
    const list = getLocalEvidenceRecords(companyId);
    const updated = [item, ...list.filter((x) => x.id !== item.id)].slice(0, 100);
    localStorage.setItem(getStorageKey(companyId), JSON.stringify(updated));
  } catch (err) {
    console.warn('[photoEvidence.service] localStorage save error:', err);
  }
}

/** Obtiene las evidencias registradas en Firestore bajo la subcolección evidence del lead. */
export async function getLeadEvidencesFromFirestore(companyId: string, leadId: string): Promise<PhotoEvidenceItem[]> {
  try {
    const q = query(
      collection(db, 'companies', companyId, 'leads', leadId, 'evidence'),
      orderBy('createdAt', 'desc')
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => {
      const data = d.data();
      const rawCreatedAt = data.createdAt;
      const createdAtMs = rawCreatedAt?.toMillis
        ? rawCreatedAt.toMillis()
        : rawCreatedAt?.seconds
          ? rawCreatedAt.seconds * 1000
          : Date.now();

      return {
        id: d.id,
        leadId,
        photoUrl: (data.downloadUrl || data.photoUrl || '') as string,
        shortUrl: (data.shortUrl || '') as string,
        storagePath: (data.storagePath || '') as string,
        notes: (data.note || data.notes || '') as string,
        actionLabel: (data.actionLabel || 'Evidencia fotográfica') as string,
        context: (data.context || '') as string,
        isAnEvent: false,
        authorId: (data.uploadedBy || '') as string,
        authorName: (data.uploadedByName || 'Asesor') as string,
        createdAt: createdAtMs,
      };
    });
  } catch (err) {
    console.warn('[photoEvidence.service] getLeadEvidencesFromFirestore error:', err);
    return [];
  }
}

/**
 * Busca un contacto por número de teléfono en el CRM.
 */
export async function searchLeadForPhotoEvidence(
  companyId: string,
  phone: string,
  currentUserId?: string,
  _currentUserName?: string,
  isAdmin?: boolean
): Promise<SearchLeadResult> {
  const cleanPhone = phone.trim();
  const digits = cleanPhone.replace(/\D/g, '');

  if (!cleanPhone || digits.length < 7) {
    return {
      found: false,
      lead: null,
      canUpload: false,
      message: 'Por favor ingresa un número de teléfono válido (mínimo 7 dígitos).',
      evidences: [],
    };
  }

  // Formato internacional para Colombia si son 10 dígitos (ej. +573143144946)
  const formattedPhone = cleanPhone.startsWith('+')
    ? cleanPhone
    : digits.length === 10 && digits.startsWith('3')
      ? `+57${digits}`
      : cleanPhone;

  // 1. Buscar en los leads del CRM
  const [leadResult, advisors] = await Promise.all([
    listLeadsPage({
      companyId,
      pageSize: 20,
      sortField: 'lastMessageAt',
      sortDir: 'desc',
      filters: {
        search: cleanPhone,
        status: 'all',
        aiEnabled: 'all',
        assignedTo: 'all',
        tags: [],
        inboxId: 'all',
        listId: 'all',
        source: 'all',
      },
    }).catch((err) => {
      console.warn('[photoEvidence.service] listLeadsPage error:', err);
      return { leads: [] };
    }),
    listAdvisors(companyId).catch(() => [] as Advisor[]),
  ]);

  let foundLead = leadResult.leads.find((l) => {
    const lDigits = (l.phone || '').replace(/\D/g, '');
    if (l.phone === cleanPhone || l.phone === formattedPhone) return true;
    if (digits.length >= 7 && lDigits.endsWith(digits.slice(-7))) return true;
    if (digits && lDigits === digits) return true;
    return false;
  }) ?? leadResult.leads[0];

  // 2. Si no existe en el CRM, se crea el contacto para poder registrarle la evidencia
  if (!foundLead) {
    try {
      const createRes = await createContact({
        companyId,
        phone: formattedPhone,
        name: '',
      });
      if (createRes.leadId) {
        foundLead = {
          id: createRes.leadId,
          companyId,
          name: '',
          phone: formattedPhone,
          status: 'active',
          source: 'manual',
          createdAt: { toMillis: () => Date.now() } as never,
          updatedAt: { toMillis: () => Date.now() } as never,
          assignedTo: currentUserId ?? null,
        } as never;
      }
    } catch (createErr) {
      console.warn('[photoEvidence.service] createContact error:', createErr);
    }
  }

  if (!foundLead) {
    return {
      found: false,
      lead: null,
      canUpload: false,
      message: `No se encontró ningún contacto con el número "${cleanPhone}".`,
      evidences: [],
    };
  }

  const assignedAdvisorObj = advisors.find((a) => a.id === foundLead.assignedTo);
  const assignedAdvisorName = assignedAdvisorObj?.displayName || assignedAdvisorObj?.email || 'Sin asignar';

  // 3. Permisos: el asesor asignado en el CRM o un administrador.
  const canUpload = Boolean(isAdmin || (currentUserId && foundLead.assignedTo === currentUserId));

  let permissionMessage = '';
  if (!canUpload) {
    permissionMessage = assignedAdvisorName !== 'Sin asignar'
      ? `Este contacto está asignado al asesor ${assignedAdvisorName}. Solo el asesor asignado o un administrador puede registrar evidencias fotográficas.`
      : 'No tienes permisos para registrar bitácora o evidencias en este cliente.';
  }

  // Obtener evidencias registradas previamente (tanto de Firestore como del caché local)
  const firestoreEvidences = await getLeadEvidencesFromFirestore(companyId, foundLead.id);
  const localEvidences = getLocalEvidenceRecords(companyId).filter(
    (e) => e.leadId === foundLead.id || (e.leadPhone && (e.leadPhone === cleanPhone || e.leadPhone === formattedPhone))
  );

  const seenKeys = new Set<string>();
  const leadEvidences: PhotoEvidenceItem[] = [];
  for (const item of [...firestoreEvidences, ...localEvidences]) {
    const key = item.photoUrl || item.id;
    if (key && !seenKeys.has(key)) {
      seenKeys.add(key);
      leadEvidences.push(item);
    }
  }

  const displayName = foundLead.name || `Contacto ${formattedPhone}`;

  return {
    found: true,
    lead: {
      id: foundLead.id,
      name: displayName,
      phone: foundLead.phone || formattedPhone,
      status: (foundLead.status || 'new') as never,
      assignedTo: foundLead.assignedTo ?? null,
      assignedAdvisorName,
    },
    canUpload,
    message: permissionMessage,
    evidences: leadEvidences,
  };
}

/**
 * Sube una fotografía de evidencia a Firebase Storage con seguimiento de progreso.
 */
export async function uploadEvidencePhoto(
  file: File,
  companyId: string,
  leadId: string,
  onProgress?: (p: UploadProgress) => void
): Promise<UploadResult> {
  const timestamp = Date.now();
  const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
  const storagePath = `companies/${companyId}/media/${leadId}/${timestamp}_evidence_${safeName}`;
  const storageRef = ref(storage, storagePath);

  return new Promise((resolve, reject) => {
    const uploadTask = uploadBytesResumable(storageRef, file, {
      contentType: file.type || 'image/jpeg',
    });

    uploadTask.on(
      'state_changed',
      (snapshot) => {
        const percent = Math.round((snapshot.bytesTransferred / snapshot.totalBytes) * 100);
        onProgress?.({ percent, state: snapshot.state as UploadProgress['state'] });
      },
      (error) => {
        console.error('[photoEvidence.service] Upload error:', error);
        reject(error);
      },
      async () => {
        const downloadUrl = await getDownloadURL(uploadTask.snapshot.ref);
        resolve({ downloadUrl, storagePath });
      }
    );
  });
}

/**
 * Registra la evidencia fotográfica en el CRM (fotos, bitácora del lead, nota de
 * ficha técnica y último seguimiento) con la función postLeadEvidence.
 */
const _postLeadEvidence = httpsCallable<
  {
    companyId: string;
    leadId: string;
    note?: string;
    actionLabel?: string;
    context?: string;
    isAnEvent?: boolean;
    scheduledDate?: string | null;
    attachments: EvidenceAttachmentItem[];
  },
  { ok: boolean; shortUrls: string[] }
>(functions, 'postLeadEvidence');

export async function submitPhotoEvidence(
  input: SubmitPhotoEvidenceInput & {
    leadName?: string;
    leadPhone?: string;
    authorName?: string;
    authorId?: string;
    fileName?: string;
    contentType?: string;
  }
): Promise<SubmitPhotoEvidenceResult> {
  const attachments = (input.attachments && input.attachments.length > 0)
    ? input.attachments
    : [
        {
          downloadUrl: input.photoUrl || '',
          storagePath: input.storagePath || '',
          contentType: input.contentType || 'image/jpeg',
          fileName: input.fileName || 'evidencia.jpg',
        },
      ];

  const res = await _postLeadEvidence({
    companyId: input.companyId,
    leadId: input.leadId,
    note: input.notes.trim(),
    actionLabel: input.actionLabel || 'Visita Terreno Realizada',
    context: input.context || 'Comercial',
    isAnEvent: input.isAnEvent || false,
    scheduledDate: input.scheduledDate || null,
    attachments,
  });

  const evidenceId = `ev_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  for (let i = 0; i < attachments.length; i++) {
    const att = attachments[i];
    const record: PhotoEvidenceItem = {
      id: `${evidenceId}_${i}`,
      leadId: input.leadId,
      leadName: input.leadName || 'Cliente',
      leadPhone: input.leadPhone || '',
      photoUrl: att.downloadUrl,
      shortUrl: res.data.shortUrls?.[i],
      storagePath: att.storagePath,
      notes: input.notes.trim(),
      actionLabel: input.actionLabel || 'Visita Terreno Realizada',
      context: input.context || 'Comercial',
      isAnEvent: input.isAnEvent,
      scheduledDate: input.scheduledDate || null,
      authorId: input.authorId || '',
      authorName: input.authorName || 'Asesor',
      createdAt: Date.now(),
    };
    saveLocalEvidenceRecord(input.companyId, record);
  }

  return { ok: true, evidenceId };
}

/**
 * Lista las evidencias más recientes de la empresa o filtradas por lead.
 */
export async function listPhotoEvidences(
  companyId: string,
  leadId?: string,
  limit = 20
): Promise<PhotoEvidenceItem[]> {
  if (leadId) {
    const firestoreItems = await getLeadEvidencesFromFirestore(companyId, leadId);
    if (firestoreItems.length > 0) return firestoreItems.slice(0, limit);
  }
  const all = getLocalEvidenceRecords(companyId);
  const filtered = leadId ? all.filter((x) => x.leadId === leadId) : all;
  return filtered.slice(0, limit);
}

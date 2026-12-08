import { jsonResponse, preflight, requireUser, safeErrorCode } from '../_shared/http.ts'

const allowedBuckets = new Set(['receipts', 'statements'])
const allowedImageTypes = new Set(['image/jpeg', 'image/png', 'image/webp'])

Deno.serve(async request => {
  if (request.method === 'OPTIONS') return preflight(request)
  if (request.method !== 'POST') return jsonResponse(request, { error_code: 'method_not_allowed' }, 405)

  try {
    const auth = await requireUser(request)
    const input = await request.json().catch(() => ({}))
    const action = String(input?.action ?? '')
    const bucketId = String(input?.bucket_id ?? '')
    if (!allowedBuckets.has(bucketId)) throw new Error('invalid_storage_path')

    if (action === 'create_upload_url') {
      const rawName = String(input?.file_name ?? '')
      const safeName = rawName.replace(/[^a-zA-Z0-9._ -]/g, '_').slice(-120) || 'import'
      if (rawName.includes('/') || rawName.includes('\\') || rawName.includes('..')) throw new Error('invalid_storage_path')
      const contentType = String(input?.content_type ?? '')
      if (bucketId === 'receipts' && !allowedImageTypes.has(contentType)) throw new Error('unsupported_image_type')
      if (bucketId === 'statements' && contentType !== 'text/csv') throw new Error('unsupported_statement_type')

      const objectPath = `${auth.user.id}/${crypto.randomUUID()}-${safeName}`
      const { data, error } = await auth.admin.storage.from(bucketId).createSignedUploadUrl(objectPath)
      if (error || !data) throw new Error('signed_url_failed')
      return jsonResponse(request, { path: data.path, token: data.token, signed_url: data.signedUrl })
    }

    if (action === 'create_download_url') {
      const objectPath = String(input?.object_path ?? '')
      if (!objectPath.startsWith(`${auth.user.id}/`) || objectPath.length > 512 || objectPath.includes('..')) {
        throw new Error('invalid_storage_path')
      }
      const { data, error } = await auth.admin.storage.from(bucketId).createSignedUrl(objectPath, 300)
      if (error || !data?.signedUrl) throw new Error('signed_url_failed')
      return jsonResponse(request, { signed_url: data.signedUrl })
    }

    throw new Error('invalid_request')
  } catch (error) {
    const code = safeErrorCode(error)
    const status = code === 'unauthorized' ? 401 : code === 'server_configuration' ? 500 : 422
    return jsonResponse(request, { error_code: code }, status)
  }
})

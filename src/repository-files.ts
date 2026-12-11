export const REPOSITORY_FILE_EXTENSIONS = ['md', 'markdown', 'pdf', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'odt', 'ods', 'odp', 'html', 'htm'] as const

const extensions = new Set<string>(REPOSITORY_FILE_EXTENSIONS)

export function isRepositoryExtension(extension: string): boolean {
  return extensions.has(extension.toLowerCase())
}

export function isRepositoryFile(path: string): boolean {
  const name = path.split(/[\\/]/u).pop() ?? ''
  const dot = name.lastIndexOf('.')
  return dot > 0 && isRepositoryExtension(name.slice(dot + 1))
}

function Test-VhdBackup {
    param([string] $Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
    $stream = [IO.File]::OpenRead($Path)
    try {
        $signature = [byte[]]::new(8)
        return ($stream.Read($signature, 0, $signature.Length) -eq $signature.Length) -and
            ([Text.Encoding]::ASCII.GetString($signature) -ceq 'vhdxfile')
    } finally {
        $stream.Dispose()
    }
}

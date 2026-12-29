// Windows Script Host, because Node cannot read the commit limit and PowerShell takes several times longer to start.
var operatingSystems = new Enumerator(GetObject('winmgmts:').ExecQuery('SELECT FreeVirtualMemory FROM Win32_OperatingSystem'));
WScript.Echo(operatingSystems.item().FreeVirtualMemory);

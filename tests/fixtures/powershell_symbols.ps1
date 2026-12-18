function ConvertFrom-ResumeArgs {
  param()
  'converted'
}
filter Select-ResumeArgs {
  $_
}
workflow Invoke-ResumeWorkflow {
  'completed'
}
class ResumeArgs {
  [string] $Name
}

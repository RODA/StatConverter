file <- commandArgs(trailingOnly = TRUE)[1]
reader <- if (tools::file_ext(file) == "por") haven::read_por else haven::read_sav
raw <- reader(file, user_na = TRUE)
decoded <- reader(file)
names(raw) <- tolower(names(raw))
names(decoded) <- tolower(names(decoded))
stopifnot(identical(names(raw), c("id", "valid", "validtxt", "declared")),
    identical(as.numeric(raw$id), as.numeric(2:7)),
    identical(as.numeric(raw$valid), as.numeric(2:7)),
    identical(attr(raw$valid, "na_range"), c(2,4)),
    identical(attr(raw$valid, "na_values"), 7),
    setequal(attr(raw$validtxt, "na_values"), c("A","D","E")),
    identical(as.numeric(raw$declared), c(1,7,2,3,7,4)),
    identical(as.numeric(decoded$declared), c(1,NA,2,3,NA,4)),
    identical(as.numeric(decoded$valid), c(NA,NA,NA,5,6,NA_real_)),
    identical(as.character(decoded$validtxt), c("B","C",NA,NA,"F","G")))
cat(basename(file), "missing values verified with haven\n")
